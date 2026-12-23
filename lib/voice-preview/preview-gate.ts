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
  isExpiredAt,
  loadOrCreateHmacKey,
  mutatePreviewStateCas,
  readPreviewState,
  resolvePreviewStateDir,
  type PendingCutover,
  type PreviewAccessMode,
  type PreviewGateState,
  type RevisionRecord,
} from './preview-gate-store';

export * from './preview-gate-store';

const MAX_PROXY_BODY_BYTES = 10 * 1024 * 1024;
const MAX_HTML_INJECT_BYTES = 5 * 1024 * 1024;
const HOP_BY_HOP_REQ_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'proxy-connection', 'accept-encoding',
]);
const HOP_BY_HOP_RES_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade']);

export interface RedeemTokenOptions { stateDir?: string; rev?: number; redeemTtlMs?: number; now?: () => number; }
export interface MintedRedeemToken { token: string; rev: number; expiresAt: number; redeemPath: string; }
export interface SignedPayload {
  v: 1; typ: 'redeem' | 'session'; sid: string; rev: number; iat: number; exp: number; jti?: string;
}
export interface PreviewGateServerOptions {
  stateDir?: string; port?: number; hostname?: string; now?: () => number;
  onLog?: (entry: { level: 'info' | 'warn'; message: string; path: string; status: number }) => void;
}
export interface PreviewGateServer { port: number; baseUrl: string; stateDir: string; stop: () => void; }
export interface GateStatusSummary {
  schema_version: 1; session_id: string; generation: number; active_rev: number | null;
  latest_rev: number; pending_cutover: PendingCutover | null;
  revisions: Array<{
    rev: number; status: RevisionRecord['status']; access_mode: PreviewAccessMode;
    expires_at: number; expired: boolean; published: boolean; revoked_reason?: RevisionRecord['revokedReason'];
  }>;
  revocation_notice: string;
}

const SENSITIVE_KEY_RE =
  /^(?:token|redeem_?token|preview_?token|cookie|set_?cookie|hmac_?key|signing_?key|secret|authorization|session_?cookie|raw_?token)$/i;

export function redactPreviewText(text: string, extraSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of extraSecrets) {
    if (!secret || secret.length < 6) continue;
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('[REDACTED]');
  }
  out = out.replace(/([?&](?:token|redeem_token|preview_token|sig|signature|key|secret|auth|session)=)([^&\s'"`<>#]+)/gi, '$1[REDACTED]');
  out = out.replace(/((?:__gstack_preview|preview_session)=)([^;\s'"`<>]+)/gi, '$1[REDACTED]');
  out = out.replace(/(authorization\s*[:=]\s*(?:bearer|basic)\s+)([^\s'"`,;]+)/gi, '$1[REDACTED]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_TOKEN]');
  out = out.replace(/\b[0-9a-fA-F]{48,}\b/g, '[REDACTED_KEY]');
  return out;
}

export function redactPreviewSecrets<T>(value: T, extraSecrets: readonly string[] = []): T {
  const seen = new WeakSet<object>();
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return redactPreviewText(item, extraSecrets);
    if (item === null || typeof item !== 'object') return item;
    if (Buffer.isBuffer(item) || item instanceof Uint8Array) return '[REDACTED_BYTES]';
    if (item instanceof Error) return { name: item.name, message: redactPreviewText(item.message, extraSecrets) };
    if (seen.has(item)) return '[Circular]';
    seen.add(item);
    if (Array.isArray(item)) return item.map(walk);
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(item as Record<string, unknown>)) {
      result[key] = SENSITIVE_KEY_RE.test(key) && val !== null && val !== undefined ? '[REDACTED]' : walk(val);
    }
    return result;
  };
  return walk(value) as T;
}

export function getGateStatus(opts: { stateDir?: string; now?: () => number } = {}): GateStatusSummary {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const state = readPreviewState(stateDir, now);
  const ts = now();
  return {
    schema_version: 1,
    session_id: state.sessionId,
    generation: state.generation,
    active_rev: state.activeRev,
    latest_rev: state.latestRev,
    pending_cutover: state.pendingCutover,
    revisions: Object.values(state.revisions)
      .sort((a, b) => a.rev - b.rev)
      .map((r) => ({
        rev: r.rev,
        status: r.status,
        access_mode: r.accessMode,
        expires_at: r.expiresAt,
        expired: isExpiredAt(r.expiresAt, ts),
        published: Boolean(r.publishHandle && !r.unpublishedAt),
        ...(r.revokedReason ? { revoked_reason: r.revokedReason } : {}),
      })),
    revocation_notice: REVOCATION_POLICY_NOTICE,
  };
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
  try { actual = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<SignedPayload>;
    if (
      parsed.v !== 1 || parsed.typ !== expectedType ||
      typeof parsed.sid !== 'string' || typeof parsed.rev !== 'number' || !Number.isInteger(parsed.rev) ||
      typeof parsed.iat !== 'number' || !Number.isFinite(parsed.iat) ||
      typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp)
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
    v: 1, typ: 'redeem', sid: state.sessionId, rev, iat, exp, jti: crypto.randomBytes(16).toString('hex'),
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

function stripGatewayCookieFromHeader(cookieHeader: string): string {
  return cookieHeader
    .split(';')
    .map((p) => p.trim())
    .filter((p) => {
      if (!p) return false;
      const eq = p.indexOf('=');
      if (eq <= 0) return true;
      return p.slice(0, eq).trim() !== PREVIEW_COOKIE_NAME;
    })
    .join('; ');
}

function stripGatewaySetCookies(headers: Headers): void {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawList = typeof getSetCookie === 'function' ? getSetCookie.call(headers) : [];
  if (rawList.length === 0) {
    const single = headers.get('set-cookie');
    if (!single) return;
    const eq = single.indexOf('=');
    if (eq > 0 && single.slice(0, eq).trim() === PREVIEW_COOKIE_NAME) headers.delete('set-cookie');
    return;
  }
  const kept = rawList.filter((line) => {
    const eq = line.indexOf('=');
    return eq <= 0 || line.slice(0, eq).trim() !== PREVIEW_COOKIE_NAME;
  });
  if (kept.length === rawList.length) return;
  headers.delete('set-cookie');
  for (const line of kept) headers.append('set-cookie', line);
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function renderErrorStatusResponse(
  code: VoicePreviewResultCode,
  status: number,
  rev: number | null,
  wantsJson: boolean,
  extraHeaders: Record<string, string> = {},
): Response {
  const entry = VOICE_PREVIEW_RESULT_CODES[code];
  const headers: Record<string, string> = {
    'cache-control': 'no-store, private',
    'x-gstack-preview-code': code,
    ...extraHeaders,
  };
  if (wantsJson) {
    headers['content-type'] = 'application/json; charset=utf-8';
    return new Response(
      JSON.stringify({
        schema_version: 1, ok: false, active: false, code, http_status: status, rev,
        summary: entry.summary, fix: entry.fix, doc_url: entry.doc_url, revocation_notice: REVOCATION_POLICY_NOTICE,
      }),
      { status, headers },
    );
  }
  headers['content-type'] = 'text/html; charset=utf-8';
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Preview Unavailable</title><style>body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:24px;background:#0f172a;color:#f8fafc}' +
    'main{max-width:440px;margin:48px auto;background:#1e293b;border-radius:16px;padding:24px}h1{font-size:20px;margin:0 0 12px}' +
    'p{line-height:1.5;color:#cbd5e1;font-size:14px}code{background:#0f172a;padding:2px 6px;border-radius:6px;font-size:12px}</style></head>' +
    `<body><main><h1>Preview link no longer active</h1><p><code>${escapeHtml(code)}</code></p>` +
    `<p>${escapeHtml(entry.summary)}</p><p>${escapeHtml(REVOCATION_POLICY_NOTICE)}</p></main></body></html>`;
  return new Response(html, { status, headers });
}

function renderUnauthorizedResponse(wantsJson: boolean): Response {
  const headers: Record<string, string> = { 'cache-control': 'no-store, private' };
  if (wantsJson) {
    headers['content-type'] = 'application/json; charset=utf-8';
    return new Response(
      JSON.stringify({ schema_version: 1, ok: false, active: false, authenticated: false, revocation_notice: REVOCATION_POLICY_NOTICE }),
      { status: 401, headers },
    );
  }
  headers['content-type'] = 'text/html; charset=utf-8';
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Private Preview</title></head><body><main><h1>Private preview link required</h1>' +
      '<p>Open your one-time private preview link to authenticate this device.</p></main></body></html>',
    { status: 401, headers },
  );
}

function buildChromeStrip(rev: number, expiresAt: number): string {
  return (
    `<div id="gstack-preview-shell-bar" data-rev="${rev}" data-expires-at="${expiresAt}" ` +
    'style="position:sticky;bottom:0;left:0;right:0;z-index:2147483647;display:flex;align-items:center;' +
    'justify-content:space-between;gap:8px;padding:8px 12px;background:#0f172a;color:#f8fafc;' +
    'font:12px/1.3 -apple-system,system-ui,sans-serif;border-top:1px solid #334155">' +
    `<span><strong>Rev ${rev}</strong> · <span id="gstack-preview-countdown">active</span></span>` +
    '<a href="/__preview/inspect" style="display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:44px;padding:0 12px;color:#38bdf8;text-decoration:none;font-weight:600">Inspect</a></div>' +
    '<script src="/__preview/chrome.js" defer></script>'
  );
}

function buildChromeScript(): string {
  const noticeJson = JSON.stringify(REVOCATION_POLICY_NOTICE);
  return (
    '(function(){var bar=document.getElementById("gstack-preview-shell-bar");if(!bar)return;' +
    'var exp=Number(bar.getAttribute("data-expires-at")||"0");var el=document.getElementById("gstack-preview-countdown");' +
    'function tick(){var left=Math.max(0,Math.floor((exp-Date.now())/1000));if(el)el.textContent=left>0?Math.floor(left/60)+"m "+(left%60)+"s left":"expired";}' +
    'tick();setInterval(tick,1000);' +
    'setInterval(function(){fetch("/__preview/status",{credentials:"same-origin",cache:"no-store"})' +
    `.then(function(r){if(r.status===410||r.status===401){document.body.innerHTML='<main style="font-family:system-ui;padding:24px"><h1>Preview revoked</h1><p>'+(${noticeJson})+'</p></main>';}}).catch(function(){});},5000);})();\n`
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
        schema_version: 1, ok: true, rev: rec.rev, title: rec.inspectData?.title ?? rec.title,
        expires_at: rec.expiresAt, remaining_ms: Math.max(0, rec.expiresAt - nowMs),
        csv_headers: headers, csv_rows: rows, revocation_notice: REVOCATION_POLICY_NOTICE,
      }),
      { status: 200, headers: { ...baseHeaders, 'content-type': 'application/json; charset=utf-8' } },
    );
  }
  if (format === 'csv') {
    const csvCell = (cell: string) => {
      const safe = /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const csvBody = `${[headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n')}\n`;
    return new Response(csvBody, { status: 200, headers: { ...baseHeaders, 'content-type': 'text/csv; charset=utf-8' } });
  }
  const headHtml = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
  const bodyHtml = rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('');
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>Inspect Rev ${rec.rev}</title><style>body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:16px;background:#0f172a;color:#f8fafc}` +
    'table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px}th,td{border:1px solid #334155;padding:6px 8px;text-align:left}</style></head><body>' +
    `<h1>${escapeHtml(rec.inspectData?.title ?? rec.title)} (Rev ${rec.rev})</h1><p>${escapeHtml(REVOCATION_POLICY_NOTICE)}</p>` +
    `<table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table>${buildChromeStrip(rec.rev, rec.expiresAt)}</body></html>`;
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
      if (rec.status === 'expired' || isExpiredAt(rec.expiresAt, nowMs) || isExpiredAt(parsed.exp, nowMs)) {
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
  if (active.status === 'expired' || isExpiredAt(active.expiresAt, nowMs)) return { kind: 'gone', code: 'VOICE_PREVIEW_EXPIRED', rev: state.activeRev };
  return { kind: 'unauthorized' };
}

function handleRedeemRequest(req: Request, url: URL, stateDir: string, now: () => number): Response {
  const wantsJson = (req.headers.get('accept') ?? '').includes('application/json');
  const noReferrer = { 'referrer-policy': 'no-referrer' };
  const purpose = `${req.headers.get('sec-purpose') ?? ''} ${req.headers.get('purpose') ?? ''} ${req.headers.get('x-purpose') ?? ''}`;
  if (/\b(?:prefetch|preview|prerender)\b/i.test(purpose)) {
    return new Response('Prefetch ignored; open link directly', {
      status: 425,
      headers: { 'cache-control': 'no-store, private', ...noReferrer },
    });
  }
  const rawToken = url.searchParams.get('token');
  if (!rawToken) return renderErrorStatusResponse('VOICE_PREVIEW_TOKEN_EXPIRED', 410, null, wantsJson, noReferrer);
  const key = loadOrCreateHmacKey(stateDir);
  const payload = verifyPayload(key, rawToken, 'redeem');
  if (!payload || !payload.jti) return renderErrorStatusResponse('VOICE_PREVIEW_TOKEN_EXPIRED', 410, null, wantsJson, noReferrer);

  let errorCode: VoicePreviewResultCode | null = null;
  let issuedSession = '';
  let maxAgeSec = 0;

  mutatePreviewStateCas(
    stateDir,
    (draft) => {
      const nowMs = now();
      if (payload.sid !== draft.sessionId) { errorCode = 'VOICE_PREVIEW_TOKEN_EXPIRED'; return false; }
      if (draft.consumedTokens[payload.jti!]) { errorCode = 'VOICE_PREVIEW_TOKEN_USED'; return false; }
      if (isExpiredAt(payload.exp, nowMs)) { errorCode = 'VOICE_PREVIEW_TOKEN_EXPIRED'; return false; }
      const rec = draft.revisions[String(payload.rev)];
      if (!rec) { errorCode = 'VOICE_PREVIEW_TOKEN_EXPIRED'; return false; }
      if (rec.status === 'revoked') { errorCode = 'VOICE_PREVIEW_REVOKED'; return false; }
      if (rec.status === 'expired' || isExpiredAt(rec.expiresAt, nowMs)) { errorCode = 'VOICE_PREVIEW_EXPIRED'; return false; }
      if (draft.activeRev !== payload.rev) { errorCode = 'VOICE_PREVIEW_TOKEN_EXPIRED'; return false; }
      draft.consumedTokens[payload.jti!] = Math.max(payload.exp, nowMs + DEFAULT_REDEEM_TTL_MS);
      issuedSession = signPayload(key, {
        v: 1, typ: 'session', sid: draft.sessionId, rev: payload.rev, iat: nowMs, exp: rec.expiresAt,
      });
      maxAgeSec = Math.max(1, Math.floor((rec.expiresAt - nowMs) / 1000));
    },
    { bumpControl: false, now },
  );

  if (errorCode) return renderErrorStatusResponse(errorCode, 410, payload.rev, wantsJson, noReferrer);
  const forwardedProto = (req.headers.get('x-forwarded-proto') ?? '').split(',')[0]?.trim().toLowerCase();
  const isHttps = url.protocol === 'https:' || forwardedProto === 'https';
  const cookieAttrs = [
    `${PREVIEW_COOKIE_NAME}=${issuedSession}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${maxAgeSec}`,
    ...(isHttps ? ['Secure'] : []),
  ].join('; ');
  return new Response(null, {
    status: 302,
    headers: { location: '/', 'set-cookie': cookieAttrs, 'cache-control': 'no-store, private', ...noReferrer },
  });
}

const STREAM_REVOCATION_POLL_MS = 100;

function checkRevisionStillActive(
  stateDir: string,
  sessionId: string,
  rev: number,
  expiresAt: number,
  now: () => number,
): VoicePreviewResultCode | null {
  const nowMs = now();
  if (isExpiredAt(expiresAt, nowMs)) return 'VOICE_PREVIEW_EXPIRED';
  try {
    const state = readPreviewState(stateDir, now);
    if (state.sessionId !== sessionId) return 'VOICE_PREVIEW_REVOKED';
    const rec = state.revisions[String(rev)];
    if (!rec || rec.status === 'revoked' || state.activeRev !== rev) return 'VOICE_PREVIEW_REVOKED';
    if (rec.status === 'expired' || isExpiredAt(rec.expiresAt, nowMs)) return 'VOICE_PREVIEW_EXPIRED';
    return null;
  } catch {
    return 'VOICE_PREVIEW_UNAVAILABLE';
  }
}

function createRevocableStream(
  source: ReadableStream<Uint8Array>,
  controller: AbortController,
  stateDir: string,
  sessionId: string,
  rev: number,
  expiresAt: number,
  now: () => number,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stopStream = (abortUpstream: boolean): void => {
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
    if (abortUpstream) {
      try { controller.abort(); } catch { /* ignore */ }
      reader.cancel().catch(() => {});
    }
  };

  return new ReadableStream<Uint8Array>({
    start(streamCtrl) {
      pollTimer = setInterval(() => {
        if (closed) return;
        if (checkRevisionStillActive(stateDir, sessionId, rev, expiresAt, now) !== null) {
          closed = true;
          stopStream(true);
          try { streamCtrl.close(); } catch { /* already closed */ }
        }
      }, STREAM_REVOCATION_POLL_MS);
      if (typeof (pollTimer as { unref?: () => void }).unref === 'function') {
        (pollTimer as { unref: () => void }).unref();
      }
    },
    async pull(streamCtrl) {
      if (closed) return;
      if (checkRevisionStillActive(stateDir, sessionId, rev, expiresAt, now) !== null) {
        closed = true;
        stopStream(true);
        try { streamCtrl.close(); } catch { /* ignore */ }
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (closed) return;
        if (done) {
          closed = true;
          stopStream(false);
          try { streamCtrl.close(); } catch { /* ignore */ }
          return;
        }
        if (checkRevisionStillActive(stateDir, sessionId, rev, expiresAt, now) !== null) {
          closed = true;
          stopStream(true);
          try { streamCtrl.close(); } catch { /* ignore */ }
          return;
        }
        if (value && value.byteLength > 0) streamCtrl.enqueue(value);
      } catch {
        if (!closed) {
          closed = true;
          stopStream(true);
          try { streamCtrl.close(); } catch { /* ignore */ }
        }
      }
    },
    cancel() {
      closed = true;
      stopStream(true);
    },
  });
}

async function proxyUpstreamRequest(
  req: Request,
  url: URL,
  stateDir: string,
  sessionId: string,
  rec: RevisionRecord,
  now: () => number,
  wantsJson: boolean,
): Promise<Response> {
  const upstreamOrigin = assertLoopbackUpstreamUrl(rec.upstreamUrl);
  const targetUrl = `${upstreamOrigin}${url.pathname}${url.search}`;
  const fwdHeaders = new Headers();
  req.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_REQ_HEADERS.has(lower)) return;
    if (lower === 'cookie') {
      const filtered = stripGatewayCookieFromHeader(value);
      if (filtered) fwdHeaders.set('cookie', filtered);
      return;
    }
    fwdHeaders.set(name, value);
  });
  fwdHeaders.set('accept-encoding', 'identity');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const init: RequestInit = { method: req.method, headers: fwdHeaders, redirect: 'manual', signal: controller.signal };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const buf = await req.arrayBuffer();
      if (buf.byteLength > MAX_PROXY_BODY_BYTES) {
        clearTimeout(timer);
        return new Response('Payload Too Large', { status: 413, headers: { 'cache-control': 'no-store, private' } });
      }
      init.body = buf;
    }
    const upstreamRes = await fetch(targetUrl, init);
    clearTimeout(timer);
    const headerErr = checkRevisionStillActive(stateDir, sessionId, rec.rev, rec.expiresAt, now);
    if (headerErr) {
      try { controller.abort(); } catch { /* ignore */ }
      upstreamRes.body?.cancel().catch(() => {});
      return renderErrorStatusResponse(headerErr, headerErr === 'VOICE_PREVIEW_UNAVAILABLE' ? 503 : 410, rec.rev, wantsJson);
    }
    const resHeaders = new Headers(upstreamRes.headers);
    for (const h of HOP_BY_HOP_RES_HEADERS) resHeaders.delete(h);
    if (resHeaders.has('content-encoding')) {
      resHeaders.delete('content-encoding');
      resHeaders.delete('content-length');
    }
    stripGatewaySetCookies(resHeaders);
    resHeaders.set('cache-control', 'no-store, private');
    resHeaders.set('x-gstack-preview-rev', String(rec.rev));

    const contentType = (resHeaders.get('content-type') ?? '').toLowerCase();
    const shouldInject =
      req.method === 'GET' &&
      upstreamRes.status >= 200 && upstreamRes.status < 300 && upstreamRes.status !== 204 &&
      contentType.includes('text/html') &&
      url.searchParams.get('__preview_embed') !== '1';
    if (shouldInject) {
      const rawHtml = await upstreamRes.text();
      const postReadErr = checkRevisionStillActive(stateDir, sessionId, rec.rev, rec.expiresAt, now);
      if (postReadErr) {
        return renderErrorStatusResponse(postReadErr, postReadErr === 'VOICE_PREVIEW_UNAVAILABLE' ? 503 : 410, rec.rev, wantsJson);
      }
      if (rawHtml.length <= MAX_HTML_INJECT_BYTES) {
        const html = injectShellChrome(rawHtml, rec.rev, rec.expiresAt);
        resHeaders.delete('content-length');
        return new Response(html, { status: upstreamRes.status, headers: resHeaders });
      }
      return new Response(rawHtml, { status: upstreamRes.status, headers: resHeaders });
    }
    if (!upstreamRes.body) return new Response(null, { status: upstreamRes.status, headers: resHeaders });
    const revocableBody = createRevocableStream(upstreamRes.body, controller, stateDir, sessionId, rec.rev, rec.expiresAt, now);
    return new Response(revocableBody, { status: upstreamRes.status, headers: resHeaders });
  } catch {
    clearTimeout(timer);
    return renderErrorStatusResponse('VOICE_PREVIEW_UNAVAILABLE', 503, rec.rev, true);
  }
}

function handlePreviewNamespace(
  req: Request,
  url: URL,
  record: RevisionRecord,
  state: PreviewGateState,
  now: () => number,
  wantsJson: boolean,
): Response {
  if (url.pathname === '/__preview/status') {
    return new Response(
      JSON.stringify({
        schema_version: 1, ok: true, active: true, rev: record.rev, session_id: state.sessionId,
        expires_at: record.expiresAt, remaining_ms: Math.max(0, record.expiresAt - now()),
        revocation_notice: REVOCATION_POLICY_NOTICE,
      }),
      { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, private' } },
    );
  }
  if (url.pathname === '/__preview/chrome.js') {
    return new Response(buildChromeScript(), {
      status: 200,
      headers: {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store, private',
        'x-gstack-preview-rev': String(record.rev),
      },
    });
  }
  if (url.pathname === '/__preview/inspect' || url.pathname === '/__preview/inspect.csv') {
    const fmt =
      url.pathname.endsWith('.csv') || url.searchParams.get('format') === 'csv'
        ? 'csv'
        : wantsJson || url.searchParams.get('format') === 'json'
          ? 'json'
          : 'html';
    return renderInspectSheet(record, now(), fmt);
  }
  if (url.pathname === '/__preview/shell') {
    const html =
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      `<title>${escapeHtml(record.title)}</title><style>html,body{margin:0;height:100%;display:flex;flex-direction:column}iframe{flex:1;border:0;width:100%}</style>` +
      `</head><body><iframe src="/?__preview_embed=1" title="Preview"></iframe>${buildChromeStrip(record.rev, record.expiresAt)}</body></html>`;
    return new Response(html, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store, private', 'x-gstack-preview-rev': String(record.rev) },
    });
  }
  return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store, private' } });
}

export function startPreviewGateServer(opts: PreviewGateServerOptions = {}): PreviewGateServer {
  const stateDir = resolvePreviewStateDir(opts.stateDir);
  const now = opts.now ?? Date.now;
  const keyHex = loadOrCreateHmacKey(stateDir).toString('hex');

  const logEvent = (level: 'info' | 'warn', message: string, reqUrl: string, status: number, extra: readonly string[] = []): void => {
    if (!opts.onLog) return;
    const secrets = [keyHex, ...extra];
    opts.onLog({ level, message: redactPreviewText(message, secrets), path: redactPreviewText(reqUrl, secrets), status });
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
      const wantsJson = (req.headers.get('accept') ?? '').includes('application/json') || url.pathname === '/__preview/status';
      try {
        if (url.pathname === '/__preview/redeem') {
          if (req.method !== 'GET') {
            const res = new Response('Method Not Allowed', {
              status: 405, headers: { allow: 'GET', 'cache-control': 'no-store, private', 'referrer-policy': 'no-referrer' },
            });
            logEvent('warn', 'redeem:method-not-allowed', `${url.pathname}${url.search}`, 405, reqSecrets);
            return res;
          }
          const res = handleRedeemRequest(req, url, stateDir, now);
          logEvent(res.status === 302 ? 'info' : 'warn', 'redeem', `${url.pathname}${url.search}`, res.status, reqSecrets);
          return res;
        }
        const verdict = evaluateViewerSession(req, stateDir, now);
        if (verdict.kind === 'gone') {
          const res = renderErrorStatusResponse(verdict.code, 410, verdict.rev, wantsJson);
          logEvent('warn', `blocked:${verdict.code}`, url.pathname, 410, reqSecrets);
          return res;
        }
        if (verdict.kind === 'unauthorized') {
          const res = renderUnauthorizedResponse(wantsJson);
          logEvent('warn', 'unauthorized', url.pathname, 401, reqSecrets);
          return res;
        }
        const isReserved = url.pathname === '/__preview' || url.pathname.startsWith('/__preview/');
        const res = isReserved
          ? handlePreviewNamespace(req, url, verdict.record, verdict.state, now, wantsJson)
          : await proxyUpstreamRequest(req, url, stateDir, verdict.state.sessionId, verdict.record, now, wantsJson);
        logEvent('info', `served:rev-${verdict.record.rev}`, url.pathname, res.status, reqSecrets);
        return res;
      } catch (err) {
        if (err instanceof VoicePreviewError) {
          const res = renderErrorStatusResponse(err.code, err.httpStatus, null, wantsJson);
          logEvent('warn', `error:${err.code}`, url.pathname, err.httpStatus, reqSecrets);
          return res;
        }
        const res = renderErrorStatusResponse('VOICE_PREVIEW_UNAVAILABLE', 503, null, wantsJson);
        logEvent('warn', 'error:VOICE_PREVIEW_UNAVAILABLE', url.pathname, 503, reqSecrets);
        return res;
      }
    },
  });

  const boundPort = server.port ?? opts.port ?? 0;
  return {
    port: boundPort,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    stateDir,
    stop: () => { server.stop(true); },
  };
}
