import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { resolveStateRoot, type StateRootEnv } from '../state-root';
import { isCancelCommand, type IntentSpec } from './intent';

export const VOICE_ENVELOPE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_CLARIFICATIONS = 1;
export const DEFAULT_CLARIFICATION_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_PENDING_INTENT_TTL_MS = 5 * 60 * 1000;
export const MAX_VOICE_DURATION_SECONDS = 300;
export const MAX_AUDIO_FILE_BYTES = 25 * 1024 * 1024;
const MAX_SEEN_UPDATE_IDS = 10_000;
const MAX_TERMINAL_SESSIONS = 200;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

export type EnvelopeMediaKind = 'voice_note' | 'audio_file' | 'document' | 'text' | 'callback_tap' | 'unknown';
export type VoiceSessionState = 'pending_intent' | 'awaiting_clarification' | 'ready_for_build' | 'cancelled' | 'expired' | 'exhausted' | 'closed';

export interface VoiceProvenance {
  source: string;
  mime_type: string;
  duration_seconds: number;
  filename?: string;
}

export interface UnsignedVoiceEnvelope {
  schema_version: 1;
  update_id: number;
  chat_id: string;
  message_id: number;
  sent_at_ms: number;
  media_kind: EnvelopeMediaKind;
  sender_id: string;
  sender_verified_owner: boolean;
  is_forwarded: boolean;
  is_quoted: boolean;
  voice_provenance?: VoiceProvenance;
  audio_sha256?: string;
  text?: string;
  session_id?: string;
  reply_to_question_id?: string;
}

export interface VoiceEnvelope extends UnsignedVoiceEnvelope { hmac_sha256: string }

export interface VoiceSession {
  session_id: string;
  chat_id: string;
  state: VoiceSessionState;
  created_at_ms: number;
  updated_at_ms: number;
  last_update_id: number;
  last_message_id: number;
  clarifications_used: number;
  max_clarifications: number;
  pending_question_id: string | null;
  clarification_question: string | null;
  clarification_asked_at_ms: number | null;
  clarification_expires_at_ms: number | null;
  consumed_question_ids: string[];
  builds_launched: number;
  intent: IntentSpec | null;
}

export interface VoiceSessionLedger {
  schema_version: 1;
  min_update_id_watermark?: number;
  seen_update_ids: number[];
  last_message_id_by_chat: Record<string, number>;
  sessions: Record<string, VoiceSession>;
}

export type IntakeRejectCode =
  | 'VOICE_ENVELOPE_INVALID' | 'VOICE_ENVELOPE_UNSIGNED' | 'VOICE_ENVELOPE_BAD_HMAC'
  | 'VOICE_AUDIO_HASH_MISMATCH' | 'VOICE_SENDER_NOT_OWNER' | 'VOICE_MESSAGE_FORWARDED'
  | 'VOICE_MESSAGE_QUOTED' | 'VOICE_NON_VOICE_MEDIA' | 'VOICE_MISSING_PROVENANCE'
  | 'VOICE_DUPLICATE_UPDATE_ID' | 'VOICE_STALE_MESSAGE_ID' | 'VOICE_AMBIGUOUS_SESSION'
  | 'VOICE_UNKNOWN_SESSION' | 'VOICE_QUESTION_MISMATCH' | 'VOICE_QUESTION_ALREADY_USED'
  | 'VOICE_CLARIFY_EXPIRED' | 'VOICE_CLARIFY_EXHAUSTED' | 'VOICE_SESSION_CLOSED'
  | 'VOICE_SESSION_NOT_PENDING' | 'VOICE_LEDGER_CORRUPT';

export interface AdmitEnvelopeOptions {
  hmacKey: string | Buffer;
  audioBytes?: Uint8Array | Buffer;
  audioPath?: string;
  nowMs?: number;
  maxClarifications?: number;
  pendingIntentTtlMs?: number;
  startNewSession?: boolean;
}

export type AdmitEnvelopeResult =
  | { ok: true; action: 'new_session' | 'clarification_reply' | 'follow_up_voice' | 'cancelled'; session: VoiceSession; consumedQuestionId?: string; launchesBuild: false }
  | { ok: false; code: IntakeRejectCode; reason: string; launchesBuild: false; session?: VoiceSession };

export interface RecordIntentOptions { nowMs?: number; clarificationTtlMs?: number; pendingIntentTtlMs?: number }

export type RecordIntentResult =
  | { ok: true; state: 'ready_for_build'; launchesBuild: true; session: VoiceSession }
  | { ok: true; state: 'awaiting_clarification'; launchesBuild: false; questionId: string; question: string; expiresAtMs: number; session: VoiceSession }
  | { ok: true; state: 'cancelled'; launchesBuild: false; session: VoiceSession }
  | { ok: false; code: 'VOICE_CLARIFY_EXHAUSTED' | 'VOICE_CLARIFY_EXPIRED' | 'VOICE_UNKNOWN_SESSION' | 'VOICE_SESSION_CLOSED' | 'VOICE_SESSION_NOT_PENDING' | 'VOICE_LEDGER_CORRUPT'; reason: string; launchesBuild: false; session?: VoiceSession };

const ALLOWED_VOICE_MIME_TYPES = new Set([
  'audio/ogg', 'audio/opus', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mp4',
  'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/x-caf', 'audio/caf', 'audio/amr', 'audio/3gpp',
]);
const ALLOWED_VOICE_EXTENSIONS = new Set(['.ogg', '.oga', '.opus', '.wav', '.wave', '.m4a', '.mp4', '.aac', '.webm', '.caf', '.amr', '.3gp']);
const TERMINAL_STATES = new Set<VoiceSessionState>(['cancelled', 'expired', 'exhausted', 'closed']);
const VALID_STATES = new Set<VoiceSessionState>(['pending_intent', 'awaiting_clarification', 'ready_for_build', 'cancelled', 'expired', 'exhausted', 'closed']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HEX64_RE = /^[0-9a-f]{64}$/i;
const DOMAIN_SEPARATOR = 'gstack:voice-envelope:v1\n';
const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

const isSafeKey = (key: unknown): key is string => typeof key === 'string' && key.trim().length > 0 && !FORBIDDEN_KEYS.has(key);
const safeNowMs = (nowMs: number | undefined): number => (typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now());
const safePositiveMs = (val: number | undefined, fallback: number): number => (typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback);
const safeMaxClarifications = (val: number | undefined): number => (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : DEFAULT_MAX_CLARIFICATIONS);

function hasForbiddenOwnKey(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  for (const key of Object.keys(obj as Record<string, unknown>)) if (FORBIDDEN_KEYS.has(key)) return true;
  return false;
}

export function computeAudioSha256(bytes: Uint8Array | Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !HEX64_RE.test(a) || !HEX64_RE.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) Object.defineProperty(sorted, key, { value: canonicalizeValue(v), enumerable: true, configurable: true, writable: true });
    }
    return sorted;
  }
  return value;
}

export function canonicalEnvelopePayload(envelope: UnsignedVoiceEnvelope | VoiceEnvelope): string {
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(envelope as unknown as Record<string, unknown>)) {
    if (key === 'hmac_sha256') continue;
    const v = (envelope as unknown as Record<string, unknown>)[key];
    if (v !== undefined) Object.defineProperty(copy, key, { value: v, enumerable: true, configurable: true, writable: true });
  }
  return `${DOMAIN_SEPARATOR}${JSON.stringify(canonicalizeValue(copy))}`;
}

export function signVoiceEnvelope(envelope: UnsignedVoiceEnvelope, hmacKey: string | Buffer): VoiceEnvelope {
  const keyBytes = typeof hmacKey === 'string' ? Buffer.from(hmacKey, 'utf8') : hmacKey;
  if (keyBytes.byteLength === 0) throw new Error('HMAC key must be non-empty');
  const digest = crypto.createHmac('sha256', keyBytes).update(canonicalEnvelopePayload(envelope)).digest('hex');
  return { ...envelope, hmac_sha256: digest };
}

export function verifyVoiceEnvelopeSignature(
  envelope: Partial<VoiceEnvelope>,
  hmacKey: string | Buffer,
): { ok: true } | { ok: false; code: 'VOICE_ENVELOPE_UNSIGNED' | 'VOICE_ENVELOPE_BAD_HMAC'; reason: string } {
  const sig = envelope.hmac_sha256;
  if (typeof sig !== 'string' || sig.trim() === '') {
    return { ok: false, code: 'VOICE_ENVELOPE_UNSIGNED', reason: 'Voice envelope is missing hmac_sha256 signature.' };
  }
  const keyBytes = typeof hmacKey === 'string' ? Buffer.from(hmacKey, 'utf8') : hmacKey;
  if (keyBytes.byteLength === 0) return { ok: false, code: 'VOICE_ENVELOPE_BAD_HMAC', reason: 'HMAC verification key is empty.' };
  const expected = crypto.createHmac('sha256', keyBytes).update(canonicalEnvelopePayload(envelope as UnsignedVoiceEnvelope)).digest('hex');
  if (!constantTimeHexEqual(sig, expected)) {
    return { ok: false, code: 'VOICE_ENVELOPE_BAD_HMAC', reason: 'Voice envelope HMAC-SHA256 verification failed.' };
  }
  return { ok: true };
}

export function verifyAudioIntegrity(
  expectedSha256: string | undefined,
  audioBytes?: Uint8Array | Buffer,
  audioPath?: string,
): { ok: true; actualSha256: string } | { ok: false; code: 'VOICE_AUDIO_HASH_MISMATCH'; reason: string } {
  if (typeof expectedSha256 !== 'string' || !HEX64_RE.test(expectedSha256)) {
    return { ok: false, code: 'VOICE_AUDIO_HASH_MISMATCH', reason: 'Missing or malformed audio_sha256 digest.' };
  }
  let bytes: Uint8Array | Buffer | undefined = audioBytes;
  if (!bytes && audioPath) {
    try {
      const stat = fs.lstatSync(audioPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_AUDIO_FILE_BYTES) {
        return { ok: false, code: 'VOICE_AUDIO_HASH_MISMATCH', reason: `Invalid audio file size or type at ${audioPath}.` };
      }
      bytes = fs.readFileSync(audioPath);
    } catch {
      return { ok: false, code: 'VOICE_AUDIO_HASH_MISMATCH', reason: `Unable to read audio file at ${audioPath}.` };
    }
  }
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_FILE_BYTES) {
    return { ok: false, code: 'VOICE_AUDIO_HASH_MISMATCH', reason: 'Audio bytes are required and bounded to verify audio_sha256.' };
  }
  const actualSha256 = computeAudioSha256(bytes);
  if (!constantTimeHexEqual(expectedSha256, actualSha256)) {
    return { ok: false, code: 'VOICE_AUDIO_HASH_MISMATCH', reason: 'Audio bytes do not match envelope audio_sha256.' };
  }
  return { ok: true, actualSha256 };
}

export function defaultVoiceLedgerPath(env: StateRootEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return path.join(resolveStateRoot(env, platform), 'voice-preview', 'intake-ledger.json');
}

function emptyLedger(): VoiceSessionLedger {
  return {
    schema_version: 1,
    seen_update_ids: [],
    last_message_id_by_chat: Object.create(null) as Record<string, number>,
    sessions: Object.create(null) as Record<string, VoiceSession>,
  };
}

function isValidSessionEntry(sid: string, s: unknown): s is VoiceSession {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
  const rec = s as Record<string, unknown>;
  const state = rec.state as VoiceSessionState;
  const expOk = state === 'awaiting_clarification'
    ? (typeof rec.clarification_expires_at_ms === 'number' && Number.isFinite(rec.clarification_expires_at_ms))
    : (rec.clarification_expires_at_ms === null || (typeof rec.clarification_expires_at_ms === 'number' && Number.isFinite(rec.clarification_expires_at_ms)));
  const qOk = rec.pending_question_id === null || isSafeKey(rec.pending_question_id);
  const intentOk = rec.intent === null || (typeof rec.intent === 'object' && !Array.isArray(rec.intent));
  return (
    isSafeKey(rec.session_id) && rec.session_id === sid && isSafeKey(rec.chat_id) &&
    typeof rec.state === 'string' && VALID_STATES.has(state) &&
    typeof rec.created_at_ms === 'number' && Number.isFinite(rec.created_at_ms) &&
    typeof rec.updated_at_ms === 'number' && Number.isFinite(rec.updated_at_ms) &&
    typeof rec.clarifications_used === 'number' && Number.isSafeInteger(rec.clarifications_used) && rec.clarifications_used >= 0 &&
    typeof rec.max_clarifications === 'number' && Number.isSafeInteger(rec.max_clarifications) && rec.max_clarifications >= 0 &&
    typeof rec.builds_launched === 'number' && Number.isSafeInteger(rec.builds_launched) && rec.builds_launched >= 0 &&
    expOk && qOk && intentOk &&
    Array.isArray(rec.consumed_question_ids) && rec.consumed_question_ids.every(isSafeKey)
  );
}

export function loadVoiceLedger(ledgerPath: string): VoiceSessionLedger {
  if (!fs.existsSync(ledgerPath)) return emptyLedger();
  const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as Partial<VoiceSessionLedger>;
  if (
    !raw || typeof raw !== 'object' || raw.schema_version !== 1 || !Array.isArray(raw.seen_update_ids) ||
    !raw.last_message_id_by_chat || typeof raw.last_message_id_by_chat !== 'object' || Array.isArray(raw.last_message_id_by_chat) ||
    !raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)
  ) {
    throw new Error(`Invalid voice intake ledger format at ${ledgerPath}`);
  }
  const ledger = emptyLedger();
  if (typeof raw.min_update_id_watermark === 'number' && Number.isSafeInteger(raw.min_update_id_watermark)) {
    ledger.min_update_id_watermark = raw.min_update_id_watermark;
  }
  for (const id of raw.seen_update_ids) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error(`Invalid update_id in ledger at ${ledgerPath}`);
    ledger.seen_update_ids.push(id);
  }
  for (const [chatId, msgId] of Object.entries(raw.last_message_id_by_chat)) {
    if (!isSafeKey(chatId) || typeof msgId !== 'number' || !Number.isSafeInteger(msgId)) {
      throw new Error(`Invalid chat watermark in ledger at ${ledgerPath}`);
    }
    ledger.last_message_id_by_chat[chatId] = msgId;
  }
  for (const [sid, session] of Object.entries(raw.sessions)) {
    if (!isSafeKey(sid) || !isValidSessionEntry(sid, session)) throw new Error(`Invalid session entry ${sid} in ledger at ${ledgerPath}`);
    ledger.sessions[sid] = session;
  }
  return ledger;
}

function compactLedger(ledger: VoiceSessionLedger): void {
  if (ledger.seen_update_ids.length > MAX_SEEN_UPDATE_IDS) {
    const sorted = [...ledger.seen_update_ids].sort((a, b) => a - b);
    const dropCount = sorted.length - Math.floor(MAX_SEEN_UPDATE_IDS / 2);
    ledger.min_update_id_watermark = Math.max(ledger.min_update_id_watermark ?? -1, sorted[dropCount - 1]);
    ledger.seen_update_ids = sorted.slice(dropCount);
  }
  const terminal = Object.values(ledger.sessions).filter((s) => TERMINAL_STATES.has(s.state)).sort((a, b) => a.updated_at_ms - b.updated_at_ms);
  if (terminal.length > MAX_TERMINAL_SESSIONS) {
    for (const old of terminal.slice(0, terminal.length - MAX_TERMINAL_SESSIONS)) delete ledger.sessions[old.session_id];
  }
}

export function saveVoiceLedger(ledgerPath: string, ledger: VoiceSessionLedger): void {
  compactLedger(ledger);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  atomicWriteSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
}

function releaseOwnedLock(lockPath: string, token: string): void {
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile() || st.size > 4096) return;
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token?: unknown };
    if (parsed.token === token) fs.unlinkSync(lockPath);
  } catch {
    // Lock already removed or superseded.
  }
}

function tryReclaimStaleLock(lockPath: string): boolean {
  let observedMtimeMs: number;
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile()) throw new Error(`Invalid non-regular lockfile at ${lockPath}`);
    if (Date.now() - st.mtimeMs <= LOCK_STALE_MS) return false;
    observedMtimeMs = st.mtimeMs;
  } catch (statErr) {
    if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw statErr;
  }

  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimToken = crypto.randomBytes(16).toString('hex');
  try {
    const rfd = fs.openSync(reclaimPath, 'wx', 0o600);
    try { fs.writeSync(rfd, JSON.stringify({ pid: process.pid, token: reclaimToken, acquired_at_ms: Date.now() })); } finally { fs.closeSync(rfd); }
  } catch (reclaimErr) {
    if ((reclaimErr as NodeJS.ErrnoException).code !== 'EEXIST') throw reclaimErr;
    try {
      const rSt = fs.lstatSync(reclaimPath);
      if (!rSt.isFile()) throw new Error(`Invalid non-regular reclaim lockfile at ${reclaimPath}`);
      if (Date.now() - rSt.mtimeMs > LOCK_STALE_MS) {
        try { fs.unlinkSync(reclaimPath); } catch {}
      }
    } catch (rStatErr) {
      if ((rStatErr as NodeJS.ErrnoException).code !== 'ENOENT') throw rStatErr;
    }
    return false;
  }

  try {
    const st2 = fs.lstatSync(lockPath);
    if (!st2.isFile()) throw new Error(`Invalid non-regular lockfile at ${lockPath}`);
    if (Date.now() - st2.mtimeMs > LOCK_STALE_MS && st2.mtimeMs === observedMtimeMs) {
      fs.unlinkSync(lockPath);
      return true;
    }
    return false;
  } catch (statErr) {
    if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw statErr;
  } finally {
    releaseOwnedLock(reclaimPath, reclaimToken);
  }
}

function withLedgerLock<T>(ledgerPath: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const lockPath = `${ledgerPath}.lock`;
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, acquired_at_ms: Date.now() })); } finally { fs.closeSync(fd); }
      acquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring voice intake ledger lock at ${lockPath}`);
      if (!tryReclaimStaleLock(lockPath)) Atomics.wait(SLEEP_ARRAY, 0, 0, 10);
    }
  }
  try { return fn(); } finally { releaseOwnedLock(lockPath, token); }
}

function validateVoiceNotePayload(
  envelope: VoiceEnvelope,
  audioBytes?: Uint8Array | Buffer,
  audioPath?: string,
): { ok: true } | { ok: false; code: 'VOICE_NON_VOICE_MEDIA' | 'VOICE_MISSING_PROVENANCE' | 'VOICE_AUDIO_HASH_MISMATCH'; reason: string } {
  if (envelope.media_kind !== 'voice_note') {
    return { ok: false, code: 'VOICE_NON_VOICE_MEDIA', reason: `Expected voice_note media, received ${envelope.media_kind}.` };
  }
  const prov = envelope.voice_provenance;
  if (
    !prov || typeof prov !== 'object' || typeof prov.source !== 'string' || prov.source.trim() === '' ||
    typeof prov.mime_type !== 'string' || prov.mime_type.trim() === '' ||
    typeof prov.duration_seconds !== 'number' || !Number.isFinite(prov.duration_seconds) ||
    prov.duration_seconds <= 0 || prov.duration_seconds > MAX_VOICE_DURATION_SECONDS ||
    (prov.filename !== undefined && typeof prov.filename !== 'string')
  ) {
    return { ok: false, code: 'VOICE_MISSING_PROVENANCE', reason: 'Voice note is missing valid voice_provenance metadata.' };
  }
  const baseMime = prov.mime_type.split(';')[0].trim().toLowerCase();
  const ext = prov.filename ? path.extname(prov.filename).toLowerCase() : '';
  if (!ALLOWED_VOICE_MIME_TYPES.has(baseMime) || (ext && !ALLOWED_VOICE_EXTENSIONS.has(ext))) {
    return { ok: false, code: 'VOICE_NON_VOICE_MEDIA', reason: `Disallowed voice media format (${prov.mime_type}${ext ? `, ${ext}` : ''}).` };
  }
  const hashCheck = verifyAudioIntegrity(envelope.audio_sha256, audioBytes, audioPath);
  return hashCheck.ok ? { ok: true } : hashCheck;
}

function validateEnvelopeBasics(
  envelope: Partial<VoiceEnvelope>,
  hmacKey: string | Buffer,
  ledger: VoiceSessionLedger,
): { ok: true; envelope: VoiceEnvelope } | { ok: false; code: IntakeRejectCode; reason: string } {
  if (
    !envelope || typeof envelope !== 'object' || Array.isArray(envelope) || hasForbiddenOwnKey(envelope) ||
    envelope.schema_version !== VOICE_ENVELOPE_SCHEMA_VERSION ||
    !isSafeKey(envelope.chat_id) || !isSafeKey(envelope.sender_id) ||
    (envelope.session_id !== undefined && !isSafeKey(envelope.session_id)) ||
    (envelope.reply_to_question_id !== undefined && !isSafeKey(envelope.reply_to_question_id)) ||
    !Number.isSafeInteger(envelope.update_id) || (envelope.update_id as number) < 0 ||
    !Number.isSafeInteger(envelope.message_id) || (envelope.message_id as number) < 0 ||
    typeof envelope.sent_at_ms !== 'number' || !Number.isFinite(envelope.sent_at_ms) ||
    typeof envelope.sender_verified_owner !== 'boolean' ||
    typeof envelope.is_forwarded !== 'boolean' || typeof envelope.is_quoted !== 'boolean'
  ) {
    return { ok: false, code: 'VOICE_ENVELOPE_INVALID', reason: 'Envelope is missing required schema fields or carries invalid types.' };
  }
  const sigCheck = verifyVoiceEnvelopeSignature(envelope, hmacKey);
  if (!sigCheck.ok) return sigCheck;
  const valid = envelope as VoiceEnvelope;
  if (valid.sender_verified_owner !== true) return { ok: false, code: 'VOICE_SENDER_NOT_OWNER', reason: 'Sender is not the verified owner.' };
  const watermark = ledger.min_update_id_watermark;
  if ((typeof watermark === 'number' && valid.update_id <= watermark) || ledger.seen_update_ids.includes(valid.update_id)) {
    return { ok: false, code: 'VOICE_DUPLICATE_UPDATE_ID', reason: `Duplicate update_id ${valid.update_id} rejected.` };
  }
  const prevMsgId = Object.hasOwn(ledger.last_message_id_by_chat, valid.chat_id) ? ledger.last_message_id_by_chat[valid.chat_id] : undefined;
  if (typeof prevMsgId === 'number' && valid.message_id <= prevMsgId) {
    return { ok: false, code: 'VOICE_STALE_MESSAGE_ID', reason: `Stale message_id ${valid.message_id} <= last seen ${prevMsgId} for chat ${valid.chat_id}.` };
  }
  if (valid.is_forwarded !== false) return { ok: false, code: 'VOICE_MESSAGE_FORWARDED', reason: 'Forwarded messages are rejected by voice intake.' };
  if (valid.is_quoted !== false) return { ok: false, code: 'VOICE_MESSAGE_QUOTED', reason: 'Quoted third-party messages are rejected by voice intake.' };
  return { ok: true, envelope: valid };
}

function recordLedgerWatermark(ledger: VoiceSessionLedger, envelope: VoiceEnvelope): void {
  ledger.seen_update_ids.push(envelope.update_id);
  ledger.last_message_id_by_chat[envelope.chat_id] = envelope.message_id;
}

function consumePendingQuestion(session: VoiceSession): string | undefined {
  if (!session.pending_question_id) return undefined;
  const consumed = session.pending_question_id;
  if (!session.consumed_question_ids.includes(consumed)) session.consumed_question_ids.push(consumed);
  session.pending_question_id = null;
  return consumed;
}

function expireIfNeeded(session: VoiceSession, nowMs: number, pendingIntentTtlMs = DEFAULT_PENDING_INTENT_TTL_MS): boolean {
  if (session.state === 'awaiting_clarification' && session.clarification_expires_at_ms !== null && nowMs > session.clarification_expires_at_ms) {
    consumePendingQuestion(session);
    session.state = 'expired';
    session.updated_at_ms = nowMs;
    return true;
  }
  if (session.state === 'pending_intent' && nowMs - session.updated_at_ms > pendingIntentTtlMs) {
    consumePendingQuestion(session);
    const canRecover = session.intent !== null && !session.intent.needsClarification && session.builds_launched > 0;
    session.state = canRecover ? 'ready_for_build' : 'expired';
    session.updated_at_ms = nowMs;
    return true;
  }
  return false;
}

function resolveTargetSession(
  ledger: VoiceSessionLedger,
  envelope: VoiceEnvelope,
  nowMs: number,
  startNewSession: boolean,
  pendingIntentTtlMs: number,
): { ok: true; target: VoiceSession | null; dirty: boolean } | { ok: false; code: IntakeRejectCode; reason: string; session?: VoiceSession; dirty?: boolean } {
  const qId = envelope.reply_to_question_id;
  const sId = envelope.session_id;
  if (qId) {
    const alreadyUsed = Object.values(ledger.sessions).find((s) => s.consumed_question_ids.includes(qId));
    if (alreadyUsed) {
      if (alreadyUsed.chat_id !== envelope.chat_id) return { ok: false, code: 'VOICE_QUESTION_MISMATCH', reason: `Unknown or cross-chat question ${qId}.` };
      return { ok: false, code: 'VOICE_QUESTION_ALREADY_USED', reason: `Question ${qId} has already been consumed.`, session: alreadyUsed };
    }
    const owner = Object.values(ledger.sessions).find((s) => s.pending_question_id === qId);
    if (!owner || owner.chat_id !== envelope.chat_id) return { ok: false, code: 'VOICE_QUESTION_MISMATCH', reason: `Unknown or cross-chat question ${qId}.` };
    if (sId && owner.session_id !== sId) return { ok: false, code: 'VOICE_QUESTION_MISMATCH', reason: `Question ${qId} does not belong to session ${sId}.` };
    if (expireIfNeeded(owner, nowMs, pendingIntentTtlMs)) {
      return { ok: false, code: 'VOICE_CLARIFY_EXPIRED', reason: `Clarification window expired for session ${owner.session_id}.`, session: owner, dirty: true };
    }
    return { ok: true, target: owner, dirty: false };
  }
  if (sId) {
    const session = Object.hasOwn(ledger.sessions, sId) ? ledger.sessions[sId] : undefined;
    if (!session || session.chat_id !== envelope.chat_id) return { ok: false, code: 'VOICE_UNKNOWN_SESSION', reason: `Session ${sId} not found for chat ${envelope.chat_id}.` };
    const dirty = expireIfNeeded(session, nowMs, pendingIntentTtlMs);
    if (TERMINAL_STATES.has(session.state)) {
      const code: IntakeRejectCode = session.state === 'expired' ? 'VOICE_CLARIFY_EXPIRED' : 'VOICE_SESSION_CLOSED';
      return { ok: false, code, reason: `Session ${session.session_id} is closed (${session.state}).`, session, dirty };
    }
    return { ok: true, target: session, dirty };
  }
  let dirty = false;
  let justExpiredClarify: VoiceSession | null = null;
  for (const s of Object.values(ledger.sessions)) {
    if (s.chat_id !== envelope.chat_id || TERMINAL_STATES.has(s.state)) continue;
    const wasClarify = s.state === 'awaiting_clarification';
    if (expireIfNeeded(s, nowMs, pendingIntentTtlMs)) { dirty = true; if (wasClarify) justExpiredClarify = s; }
  }
  const openInChat = Object.values(ledger.sessions).filter((s) => s.chat_id === envelope.chat_id && !TERMINAL_STATES.has(s.state));
  if (startNewSession && envelope.media_kind === 'voice_note' && !openInChat.some((s) => s.state === 'awaiting_clarification')) {
    return { ok: true, target: null, dirty };
  }
  if (openInChat.length > 1) {
    return { ok: false, code: 'VOICE_AMBIGUOUS_SESSION', reason: `Chat ${envelope.chat_id} has ${openInChat.length} active sessions; explicit session_id or reply_to_question_id binding is required.`, dirty };
  }
  if (justExpiredClarify) {
    return { ok: false, code: 'VOICE_CLARIFY_EXPIRED', reason: `Clarification window expired for session ${justExpiredClarify.session_id}.`, session: justExpiredClarify, dirty: true };
  }
  if (openInChat.length === 1) return { ok: true, target: openInChat[0], dirty };
  return { ok: true, target: null, dirty };
}

function handleTargetSession(
  ledgerPath: string,
  ledger: VoiceSessionLedger,
  target: VoiceSession,
  envelope: VoiceEnvelope,
  opts: AdmitEnvelopeOptions,
  nowMs: number,
): AdmitEnvelopeResult {
  const isCancel = (envelope.media_kind === 'text' || envelope.media_kind === 'callback_tap') && typeof envelope.text === 'string' && isCancelCommand(envelope.text);
  if (isCancel) {
    const consumedQuestionId = consumePendingQuestion(target);
    target.state = 'cancelled';
    target.updated_at_ms = nowMs;
    target.last_update_id = envelope.update_id;
    target.last_message_id = envelope.message_id;
    recordLedgerWatermark(ledger, envelope);
    saveVoiceLedger(ledgerPath, ledger);
    return { ok: true, action: 'cancelled', session: target, consumedQuestionId, launchesBuild: false };
  }
  if (target.state === 'awaiting_clarification') {
    if (envelope.media_kind === 'voice_note') {
      const voiceCheck = validateVoiceNotePayload(envelope, opts.audioBytes, opts.audioPath);
      if (!voiceCheck.ok) return { ...voiceCheck, launchesBuild: false };
      const consumedQuestionId = consumePendingQuestion(target);
      target.state = 'pending_intent';
      target.updated_at_ms = nowMs;
      target.last_update_id = envelope.update_id;
      target.last_message_id = envelope.message_id;
      recordLedgerWatermark(ledger, envelope);
      saveVoiceLedger(ledgerPath, ledger);
      return { ok: true, action: 'clarification_reply', session: target, consumedQuestionId, launchesBuild: false };
    }
    if (envelope.media_kind === 'text' || envelope.media_kind === 'callback_tap') {
      if (!envelope.reply_to_question_id || envelope.reply_to_question_id !== target.pending_question_id) {
        return { ok: false, code: 'VOICE_QUESTION_MISMATCH', reason: 'Tap/text clarification reply must explicitly bind matching pending_question_id.', launchesBuild: false, session: target };
      }
      if (typeof envelope.text !== 'string' || envelope.text.trim().length === 0) {
        return { ok: false, code: 'VOICE_ENVELOPE_INVALID', reason: 'Tap/text clarification reply must carry non-empty text.', launchesBuild: false, session: target };
      }
      const consumedQuestionId = consumePendingQuestion(target);
      target.state = 'pending_intent';
      target.updated_at_ms = nowMs;
      target.last_update_id = envelope.update_id;
      target.last_message_id = envelope.message_id;
      recordLedgerWatermark(ledger, envelope);
      saveVoiceLedger(ledgerPath, ledger);
      return { ok: true, action: 'clarification_reply', session: target, consumedQuestionId, launchesBuild: false };
    }
    return { ok: false, code: 'VOICE_NON_VOICE_MEDIA', reason: `Unsupported media_kind ${envelope.media_kind} during awaiting_clarification.`, launchesBuild: false, session: target };
  }
  if (target.state !== 'ready_for_build' || target.intent === null) {
    return { ok: false, code: 'VOICE_SESSION_NOT_PENDING', reason: `Session ${target.session_id} cannot accept follow-up in state ${target.state}.`, launchesBuild: false, session: target };
  }
  const voiceCheck = validateVoiceNotePayload(envelope, opts.audioBytes, opts.audioPath);
  if (!voiceCheck.ok) return { ...voiceCheck, launchesBuild: false, session: target };
  target.state = 'pending_intent';
  target.updated_at_ms = nowMs;
  target.last_update_id = envelope.update_id;
  target.last_message_id = envelope.message_id;
  recordLedgerWatermark(ledger, envelope);
  saveVoiceLedger(ledgerPath, ledger);
  return { ok: true, action: 'follow_up_voice', session: target, launchesBuild: false };
}

export function admitVoiceEnvelope(ledgerPath: string, rawEnvelope: Partial<VoiceEnvelope>, opts: AdmitEnvelopeOptions): AdmitEnvelopeResult {
  return withLedgerLock(ledgerPath, () => {
    let ledger: VoiceSessionLedger;
    try { ledger = loadVoiceLedger(ledgerPath); } catch (err) {
      return { ok: false, code: 'VOICE_LEDGER_CORRUPT', reason: (err as Error).message, launchesBuild: false };
    }
    const basic = validateEnvelopeBasics(rawEnvelope, opts.hmacKey, ledger);
    if (!basic.ok) return { ...basic, launchesBuild: false };
    const envelope = basic.envelope;
    const nowMs = safeNowMs(opts.nowMs);
    const pendingTtl = safePositiveMs(opts.pendingIntentTtlMs, DEFAULT_PENDING_INTENT_TTL_MS);
    const resolved = resolveTargetSession(ledger, envelope, nowMs, opts.startNewSession === true, pendingTtl);
    if (!resolved.ok) {
      if (resolved.dirty) {
        recordLedgerWatermark(ledger, envelope);
        saveVoiceLedger(ledgerPath, ledger);
      }
      return { ok: false, code: resolved.code, reason: resolved.reason, launchesBuild: false, session: resolved.session };
    }
    if (resolved.target) {
      const result = handleTargetSession(ledgerPath, ledger, resolved.target, envelope, opts, nowMs);
      if (!result.ok && resolved.dirty) saveVoiceLedger(ledgerPath, ledger);
      return result;
    }
    const voiceCheck = validateVoiceNotePayload(envelope, opts.audioBytes, opts.audioPath);
    if (!voiceCheck.ok) {
      if (resolved.dirty) saveVoiceLedger(ledgerPath, ledger);
      return { ...voiceCheck, launchesBuild: false };
    }
    const sessionId = `vs_${crypto.randomBytes(8).toString('hex')}`;
    const session: VoiceSession = {
      session_id: sessionId, chat_id: envelope.chat_id, state: 'pending_intent',
      created_at_ms: nowMs, updated_at_ms: nowMs, last_update_id: envelope.update_id, last_message_id: envelope.message_id,
      clarifications_used: 0, max_clarifications: safeMaxClarifications(opts.maxClarifications),
      pending_question_id: null, clarification_question: null, clarification_asked_at_ms: null, clarification_expires_at_ms: null,
      consumed_question_ids: [], builds_launched: 0, intent: null,
    };
    ledger.sessions[sessionId] = session;
    recordLedgerWatermark(ledger, envelope);
    saveVoiceLedger(ledgerPath, ledger);
    return { ok: true, action: 'new_session', session, launchesBuild: false };
  });
}

export function recordSessionIntent(ledgerPath: string, sessionId: string, spec: IntentSpec, opts: RecordIntentOptions = {}): RecordIntentResult {
  return withLedgerLock(ledgerPath, () => {
    if (!isSafeKey(sessionId)) return { ok: false, code: 'VOICE_UNKNOWN_SESSION', reason: 'Invalid session_id.', launchesBuild: false };
    let ledger: VoiceSessionLedger;
    try { ledger = loadVoiceLedger(ledgerPath); } catch (err) {
      return { ok: false, code: 'VOICE_LEDGER_CORRUPT', reason: (err as Error).message, launchesBuild: false };
    }
    const session = Object.hasOwn(ledger.sessions, sessionId) ? ledger.sessions[sessionId] : undefined;
    if (!session) return { ok: false, code: 'VOICE_UNKNOWN_SESSION', reason: `Session ${sessionId} not found.`, launchesBuild: false };
    const nowMs = safeNowMs(opts.nowMs);
    const pendingTtl = safePositiveMs(opts.pendingIntentTtlMs, DEFAULT_PENDING_INTENT_TTL_MS);
    if (expireIfNeeded(session, nowMs, pendingTtl)) {
      saveVoiceLedger(ledgerPath, ledger);
      return { ok: false, code: 'VOICE_CLARIFY_EXPIRED', reason: `Session ${sessionId} expired.`, launchesBuild: false, session };
    }
    if (TERMINAL_STATES.has(session.state)) {
      const code = session.state === 'expired' ? 'VOICE_CLARIFY_EXPIRED' : 'VOICE_SESSION_CLOSED';
      return { ok: false, code, reason: `Session ${sessionId} is closed (${session.state}).`, launchesBuild: false, session };
    }
    if (session.state !== 'pending_intent') {
      return { ok: false, code: 'VOICE_SESSION_NOT_PENDING', reason: `Session ${sessionId} is in state ${session.state}, not pending_intent.`, launchesBuild: false, session };
    }
    if (spec.action === 'cancel') {
      consumePendingQuestion(session);
      session.state = 'cancelled';
      session.intent = spec;
      session.updated_at_ms = nowMs;
      saveVoiceLedger(ledgerPath, ledger);
      return { ok: true, state: 'cancelled', launchesBuild: false, session };
    }
    if (!spec.needsClarification) {
      consumePendingQuestion(session);
      session.state = 'ready_for_build';
      session.intent = spec;
      session.builds_launched += 1;
      session.updated_at_ms = nowMs;
      saveVoiceLedger(ledgerPath, ledger);
      return { ok: true, state: 'ready_for_build', launchesBuild: true, session };
    }
    if (session.clarifications_used >= session.max_clarifications) {
      consumePendingQuestion(session);
      session.state = 'exhausted';
      session.intent = spec;
      session.updated_at_ms = nowMs;
      saveVoiceLedger(ledgerPath, ledger);
      return { ok: false, code: 'VOICE_CLARIFY_EXHAUSTED', reason: `Clarification budget exhausted (${session.clarifications_used}/${session.max_clarifications}); 0 builds launched.`, launchesBuild: false, session };
    }
    const ttlMs = safePositiveMs(opts.clarificationTtlMs, DEFAULT_CLARIFICATION_TTL_MS);
    const questionId = `vq_${crypto.randomBytes(8).toString('hex')}`;
    const question = spec.clarificationQuestion ?? 'Please clarify the requested change.';
    session.clarifications_used += 1;
    session.state = 'awaiting_clarification';
    session.pending_question_id = questionId;
    session.clarification_question = question;
    session.clarification_asked_at_ms = nowMs;
    session.clarification_expires_at_ms = nowMs + ttlMs;
    session.intent = spec;
    session.updated_at_ms = nowMs;
    saveVoiceLedger(ledgerPath, ledger);
    return { ok: true, state: 'awaiting_clarification', launchesBuild: false, questionId, question, expiresAtMs: session.clarification_expires_at_ms, session };
  });
}

export function closeVoiceSession(
  ledgerPath: string,
  sessionId: string,
  opts: { nowMs?: number } = {},
): { ok: true; session: VoiceSession } | { ok: false; code: 'VOICE_UNKNOWN_SESSION' | 'VOICE_LEDGER_CORRUPT'; reason: string } {
  return withLedgerLock(ledgerPath, () => {
    if (!isSafeKey(sessionId)) return { ok: false, code: 'VOICE_UNKNOWN_SESSION', reason: 'Invalid session_id.' };
    let ledger: VoiceSessionLedger;
    try { ledger = loadVoiceLedger(ledgerPath); } catch (err) { return { ok: false, code: 'VOICE_LEDGER_CORRUPT', reason: (err as Error).message }; }
    const session = Object.hasOwn(ledger.sessions, sessionId) ? ledger.sessions[sessionId] : undefined;
    if (!session) return { ok: false, code: 'VOICE_UNKNOWN_SESSION', reason: `Session ${sessionId} not found.` };
    consumePendingQuestion(session);
    session.state = 'closed';
    session.updated_at_ms = safeNowMs(opts.nowMs);
    saveVoiceLedger(ledgerPath, ledger);
    return { ok: true, session };
  });
}

export function abortPendingIntent(
  ledgerPath: string,
  sessionId: string,
  opts: { nowMs?: number } = {},
): { ok: true; session: VoiceSession } | { ok: false; code: 'VOICE_UNKNOWN_SESSION' | 'VOICE_SESSION_NOT_PENDING' | 'VOICE_LEDGER_CORRUPT'; reason: string } {
  return withLedgerLock(ledgerPath, () => {
    if (!isSafeKey(sessionId)) return { ok: false, code: 'VOICE_UNKNOWN_SESSION', reason: 'Invalid session_id.' };
    let ledger: VoiceSessionLedger;
    try { ledger = loadVoiceLedger(ledgerPath); } catch (err) { return { ok: false, code: 'VOICE_LEDGER_CORRUPT', reason: (err as Error).message }; }
    const session = Object.hasOwn(ledger.sessions, sessionId) ? ledger.sessions[sessionId] : undefined;
    if (!session) return { ok: false, code: 'VOICE_UNKNOWN_SESSION', reason: `Session ${sessionId} not found.` };
    if (session.state !== 'pending_intent') return { ok: false, code: 'VOICE_SESSION_NOT_PENDING', reason: `Session ${sessionId} is in state ${session.state}.` };
    session.state = session.intent !== null && !session.intent.needsClarification && session.builds_launched > 0 ? 'ready_for_build' : 'closed';
    session.updated_at_ms = safeNowMs(opts.nowMs);
    saveVoiceLedger(ledgerPath, ledger);
    return { ok: true, session };
  });
}
