/**
 * Result codes for voice-preview and preview-gate (lib/voice-preview/preview-gate.ts,
 * bin/gstack-preview-gate). Follows the ResultCode schema in lib/result-codes.ts
 * while staying standalone so lib/result-codes.ts stays within the 800-line
 * module-size ratchet. Every code declares an explicit docs/troubleshooting.md
 * anchor verified by test/troubleshooting-anchors.test.ts.
 */
import type { ResultCode } from './result-codes';

export interface VoicePreviewResultCodeEntry extends ResultCode {
  readonly doc_url: string;
  readonly http_status: number;
  readonly exit_code: number;
}

export const VOICE_PREVIEW_RESULT_CODES = {
  VOICE_PREVIEW_PUBLIC_FORBIDDEN: {
    anchor: 'voice-preview-public-forbidden',
    doc_url: 'docs/troubleshooting.md#voice-preview-public-forbidden',
    http_status: 403,
    exit_code: 3,
    summary: 'refused to publish a voice preview with public access_mode; previews require private access',
    fix: 'set access_mode to private_only, org, or people (never public) before staging or publishing a preview port',
  },
  VOICE_PREVIEW_REVOKED: {
    anchor: 'voice-preview-revoked',
    doc_url: 'docs/troubleshooting.md#voice-preview-revoked',
    http_status: 410,
    exit_code: 1,
    summary: 'this preview revision was revoked by a newer atomic cutover or manual teardown',
    fix: 'open a fresh one-time redeem link for the active revision; revocation stops further retrieval and cannot recall previously downloaded local copies',
  },
  VOICE_PREVIEW_EXPIRED: {
    anchor: 'voice-preview-expired',
    doc_url: 'docs/troubleshooting.md#voice-preview-expired',
    http_status: 410,
    exit_code: 1,
    summary: 'the preview revision or authenticated viewer session exceeded its TTL and is no longer served',
    fix: 'stage and confirm a new preview revision and mint a fresh one-time redeem link; expiry stops further retrieval and cannot recall previously downloaded local copies',
  },
  VOICE_PREVIEW_TOKEN_USED: {
    anchor: 'voice-preview-token-used',
    doc_url: 'docs/troubleshooting.md#voice-preview-token-used',
    http_status: 410,
    exit_code: 1,
    summary: 'this one-time preview redeem token was already consumed and cannot be replayed',
    fix: 'continue in the existing authenticated preview session or mint a new one-time redeem token for the active revision',
  },
  VOICE_PREVIEW_TOKEN_EXPIRED: {
    anchor: 'voice-preview-token-expired',
    doc_url: 'docs/troubleshooting.md#voice-preview-token-expired',
    http_status: 410,
    exit_code: 1,
    summary: 'the one-time preview redeem token is invalid, expired past its 5-minute window, or bound to a different revision',
    fix: 'mint a fresh one-time redeem token for the current active revision and open it within 5 minutes',
  },
  VOICE_PREVIEW_CAS_CONFLICT: {
    anchor: 'voice-preview-cas-conflict',
    doc_url: 'docs/troubleshooting.md#voice-preview-cas-conflict',
    http_status: 409,
    exit_code: 1,
    summary: 'atomic preview-state.json compare-and-swap failed because another writer updated the manifest concurrently',
    fix: 'read the latest generation with gstack-preview-gate status --json, run reconcile if a cutover is pending, and retry',
  },
  VOICE_PREVIEW_RECONCILE_NEEDED: {
    anchor: 'voice-preview-reconcile-needed',
    doc_url: 'docs/troubleshooting.md#voice-preview-reconcile-needed',
    http_status: 409,
    exit_code: 3,
    summary: 'an interrupted mid-cutover state or stale published port was found in preview-state.json',
    fix: 'run gstack-preview-gate reconcile to unpublish superseded ports and restore a single active revision before staging or confirming',
  },
  VOICE_PREVIEW_UNAVAILABLE: {
    anchor: 'voice-preview-unavailable',
    doc_url: 'docs/troubleshooting.md#voice-preview-unavailable',
    http_status: 503,
    exit_code: 3,
    summary: 'the preview gateway state or loopback upstream app is unavailable or rejected by safety validation',
    fix: 'verify the upstream app listens on loopback IPv4 (127.0.0.1) and inspect gstack-preview-gate status --json',
  },
} as const satisfies Record<string, VoicePreviewResultCodeEntry>;

export type VoicePreviewResultCode = keyof typeof VOICE_PREVIEW_RESULT_CODES;

export const VOICE_PREVIEW_DOC_BASE =
  'https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md';

export function voicePreviewDocUrl(code: VoicePreviewResultCode): string {
  return `${VOICE_PREVIEW_DOC_BASE}#${VOICE_PREVIEW_RESULT_CODES[code].anchor}`;
}

export function voicePreviewResultLine(
  context: string,
  code: VoicePreviewResultCode,
  detail?: string,
): string {
  const row = VOICE_PREVIEW_RESULT_CODES[code];
  const what = detail ? `${row.summary} (${detail})` : row.summary;
  return `${context}: ${what}; fix: ${row.fix} (${code})`;
}

export interface VoicePreviewErrorEnvelope {
  readonly schema_version: 1;
  readonly ok: false;
  readonly code: VoicePreviewResultCode;
  readonly http_status: number;
  readonly exit_code: number;
  readonly summary: string;
  readonly fix: string;
  readonly doc_url: string;
  readonly detail?: string;
}

export class VoicePreviewError extends Error {
  readonly code: VoicePreviewResultCode;
  readonly httpStatus: number;
  readonly exitCode: number;
  readonly anchor: string;
  readonly docUrl: string;
  readonly fix: string;
  readonly detail?: string;

  constructor(code: VoicePreviewResultCode, detail?: string) {
    const entry = VOICE_PREVIEW_RESULT_CODES[code];
    super(voicePreviewResultLine('preview-gate', code, detail));
    this.name = 'VoicePreviewError';
    this.code = code;
    this.httpStatus = entry.http_status;
    this.exitCode = entry.exit_code;
    this.anchor = entry.anchor;
    this.docUrl = entry.doc_url;
    this.fix = entry.fix;
    this.detail = detail;
  }

  toEnvelope(): VoicePreviewErrorEnvelope {
    const entry = VOICE_PREVIEW_RESULT_CODES[this.code];
    return {
      schema_version: 1,
      ok: false,
      code: this.code,
      http_status: entry.http_status,
      exit_code: entry.exit_code,
      summary: entry.summary,
      fix: entry.fix,
      doc_url: entry.doc_url,
      ...(this.detail ? { detail: this.detail } : {}),
    };
  }
}
