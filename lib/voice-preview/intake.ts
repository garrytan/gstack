import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { resolveStateRoot, type StateRootEnv } from '../state-root';
import { isCancelCommand, type IntentSpec } from './intent';

export const VOICE_ENVELOPE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_CLARIFICATIONS = 1;
export const DEFAULT_CLARIFICATION_TTL_MS = 10 * 60 * 1000;

export type EnvelopeMediaKind =
  | 'voice_note'
  | 'audio_file'
  | 'document'
  | 'text'
  | 'callback_tap'
  | 'unknown';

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

export interface VoiceEnvelope extends UnsignedVoiceEnvelope {
  hmac_sha256: string;
}

export type VoiceSessionState =
  | 'pending_intent'
  | 'awaiting_clarification'
  | 'ready_for_build'
  | 'cancelled'
  | 'expired'
  | 'exhausted'
  | 'closed';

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
  seen_update_ids: number[];
  last_message_id_by_chat: Record<string, number>;
  sessions: Record<string, VoiceSession>;
}

export type IntakeRejectCode =
  | 'VOICE_ENVELOPE_INVALID'
  | 'VOICE_ENVELOPE_UNSIGNED'
  | 'VOICE_ENVELOPE_BAD_HMAC'
  | 'VOICE_AUDIO_HASH_MISMATCH'
  | 'VOICE_SENDER_NOT_OWNER'
  | 'VOICE_MESSAGE_FORWARDED'
  | 'VOICE_MESSAGE_QUOTED'
  | 'VOICE_NON_VOICE_MEDIA'
  | 'VOICE_MISSING_PROVENANCE'
  | 'VOICE_DUPLICATE_UPDATE_ID'
  | 'VOICE_STALE_MESSAGE_ID'
  | 'VOICE_AMBIGUOUS_SESSION'
  | 'VOICE_UNKNOWN_SESSION'
  | 'VOICE_QUESTION_MISMATCH'
  | 'VOICE_QUESTION_ALREADY_USED'
  | 'VOICE_CLARIFY_EXPIRED'
  | 'VOICE_CLARIFY_EXHAUSTED'
  | 'VOICE_SESSION_CLOSED';

export interface AdmitEnvelopeOptions {
  hmacKey: string | Buffer;
  audioBytes?: Uint8Array | Buffer;
  audioPath?: string;
  nowMs?: number;
  maxClarifications?: number;
  startNewSession?: boolean;
}

export type AdmitEnvelopeResult =
  | {
      ok: true;
      action: 'new_session' | 'clarification_reply' | 'follow_up_voice' | 'cancelled';
      session: VoiceSession;
      consumedQuestionId?: string;
      launchesBuild: false;
    }
  | {
      ok: false;
      code: IntakeRejectCode;
      reason: string;
      launchesBuild: false;
      session?: VoiceSession;
    };

export interface RecordIntentOptions {
  nowMs?: number;
  clarificationTtlMs?: number;
}

export type RecordIntentResult =
  | { ok: true; state: 'ready_for_build'; launchesBuild: true; session: VoiceSession }
  | {
      ok: true;
      state: 'awaiting_clarification';
      launchesBuild: false;
      questionId: string;
      question: string;
      expiresAtMs: number;
      session: VoiceSession;
    }
  | { ok: true; state: 'cancelled'; launchesBuild: false; session: VoiceSession }
  | {
      ok: false;
      code: 'VOICE_CLARIFY_EXHAUSTED' | 'VOICE_UNKNOWN_SESSION' | 'VOICE_SESSION_CLOSED';
      reason: string;
      launchesBuild: false;
      session?: VoiceSession;
    };

const ALLOWED_VOICE_MIME_TYPES = new Set([
  'audio/ogg',
  'audio/opus',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/webm',
  'audio/x-caf',
  'audio/caf',
  'audio/amr',
  'audio/3gpp',
]);

const DISALLOWED_VOICE_EXTENSIONS = new Set([
  '.mp3', '.pdf', '.txt', '.zip', '.doc', '.docx', '.csv', '.json', '.png', '.jpg', '.jpeg', '.exe',
]);

const TERMINAL_STATES = new Set<VoiceSessionState>(['cancelled', 'expired', 'exhausted', 'closed']);
const HEX64_RE = /^[0-9a-f]{64}$/i;
const DOMAIN_SEPARATOR = 'gstack:voice-envelope:v1\n';

export function computeAudioSha256(bytes: Uint8Array | Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!HEX64_RE.test(a) || !HEX64_RE.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) sorted[key] = canonicalizeValue(v);
    }
    return sorted;
  }
  return value;
}

export function canonicalEnvelopePayload(envelope: UnsignedVoiceEnvelope | VoiceEnvelope): string {
  const copy: Record<string, unknown> = { ...(envelope as unknown as Record<string, unknown>) };
  delete copy.hmac_sha256;
  return `${DOMAIN_SEPARATOR}${JSON.stringify(canonicalizeValue(copy))}`;
}

export function signVoiceEnvelope(envelope: UnsignedVoiceEnvelope, hmacKey: string | Buffer): VoiceEnvelope {
  const keyBytes = typeof hmacKey === 'string' ? Buffer.from(hmacKey, 'utf8') : hmacKey;
  if (keyBytes.byteLength === 0) {
    throw new Error('HMAC key must be non-empty');
  }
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
  if (keyBytes.byteLength === 0) {
    return { ok: false, code: 'VOICE_ENVELOPE_BAD_HMAC', reason: 'HMAC verification key is empty.' };
  }
  const expected = crypto
    .createHmac('sha256', keyBytes)
    .update(canonicalEnvelopePayload(envelope as UnsignedVoiceEnvelope))
    .digest('hex');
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
      bytes = fs.readFileSync(audioPath);
    } catch {
      return { ok: false, code: 'VOICE_AUDIO_HASH_MISMATCH', reason: `Unable to read audio file at ${audioPath}.` };
    }
  }
  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, code: 'VOICE_AUDIO_HASH_MISMATCH', reason: 'Audio bytes are required to verify audio_sha256.' };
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
  return { schema_version: 1, seen_update_ids: [], last_message_id_by_chat: {}, sessions: {} };
}

export function loadVoiceLedger(ledgerPath: string): VoiceSessionLedger {
  if (!fs.existsSync(ledgerPath)) return emptyLedger();
  const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as Partial<VoiceSessionLedger>;
  if (
    !raw ||
    raw.schema_version !== 1 ||
    !Array.isArray(raw.seen_update_ids) ||
    !raw.last_message_id_by_chat ||
    typeof raw.last_message_id_by_chat !== 'object' ||
    !raw.sessions ||
    typeof raw.sessions !== 'object'
  ) {
    throw new Error(`Invalid voice intake ledger format at ${ledgerPath}`);
  }
  return raw as VoiceSessionLedger;
}

export function saveVoiceLedger(ledgerPath: string, ledger: VoiceSessionLedger): void {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  atomicWriteSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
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
    !prov ||
    typeof prov.source !== 'string' ||
    prov.source.trim() === '' ||
    typeof prov.mime_type !== 'string' ||
    prov.mime_type.trim() === '' ||
    typeof prov.duration_seconds !== 'number' ||
    !Number.isFinite(prov.duration_seconds) ||
    prov.duration_seconds <= 0 ||
    prov.duration_seconds > 3600
  ) {
    return { ok: false, code: 'VOICE_MISSING_PROVENANCE', reason: 'Voice note is missing required voice_provenance metadata.' };
  }
  const baseMime = prov.mime_type.split(';')[0].trim().toLowerCase();
  const ext = prov.filename ? path.extname(prov.filename).toLowerCase() : '';
  if (!ALLOWED_VOICE_MIME_TYPES.has(baseMime) || (ext && DISALLOWED_VOICE_EXTENSIONS.has(ext))) {
    return { ok: false, code: 'VOICE_NON_VOICE_MEDIA', reason: `Disallowed voice media format (${prov.mime_type}${ext ? `, ${ext}` : ''}).` };
  }
  const hashCheck = verifyAudioIntegrity(envelope.audio_sha256, audioBytes, audioPath);
  if (!hashCheck.ok) return hashCheck;
  return { ok: true };
}

function validateEnvelopeBasics(
  envelope: Partial<VoiceEnvelope>,
  hmacKey: string | Buffer,
  ledger: VoiceSessionLedger,
): { ok: true; envelope: VoiceEnvelope } | { ok: false; code: IntakeRejectCode; reason: string } {
  if (
    !envelope ||
    envelope.schema_version !== VOICE_ENVELOPE_SCHEMA_VERSION ||
    typeof envelope.chat_id !== 'string' ||
    envelope.chat_id.trim() === '' ||
    typeof envelope.sender_id !== 'string' ||
    envelope.sender_id.trim() === '' ||
    !Number.isSafeInteger(envelope.update_id) ||
    (envelope.update_id as number) < 0 ||
    !Number.isSafeInteger(envelope.message_id) ||
    (envelope.message_id as number) < 0 ||
    typeof envelope.sent_at_ms !== 'number' ||
    !Number.isFinite(envelope.sent_at_ms)
  ) {
    return { ok: false, code: 'VOICE_ENVELOPE_INVALID', reason: 'Envelope is missing required schema fields.' };
  }
  const sigCheck = verifyVoiceEnvelopeSignature(envelope, hmacKey);
  if (!sigCheck.ok) return sigCheck;
  const valid = envelope as VoiceEnvelope;
  if (valid.sender_verified_owner !== true) {
    return { ok: false, code: 'VOICE_SENDER_NOT_OWNER', reason: 'Sender is not the verified owner.' };
  }
  if (ledger.seen_update_ids.includes(valid.update_id)) {
    return { ok: false, code: 'VOICE_DUPLICATE_UPDATE_ID', reason: `Duplicate update_id ${valid.update_id} rejected.` };
  }
  const prevMsgId = ledger.last_message_id_by_chat[valid.chat_id];
  if (typeof prevMsgId === 'number' && valid.message_id <= prevMsgId) {
    return {
      ok: false,
      code: 'VOICE_STALE_MESSAGE_ID',
      reason: `Stale message_id ${valid.message_id} <= last seen ${prevMsgId} for chat ${valid.chat_id}.`,
    };
  }
  if (valid.is_forwarded === true) {
    return { ok: false, code: 'VOICE_MESSAGE_FORWARDED', reason: 'Forwarded messages are rejected by voice intake.' };
  }
  if (valid.is_quoted === true) {
    return { ok: false, code: 'VOICE_MESSAGE_QUOTED', reason: 'Quoted third-party messages are rejected by voice intake.' };
  }
  return { ok: true, envelope: valid };
}

function recordLedgerWatermark(ledger: VoiceSessionLedger, envelope: VoiceEnvelope): void {
  ledger.seen_update_ids.push(envelope.update_id);
  ledger.last_message_id_by_chat[envelope.chat_id] = envelope.message_id;
}

function consumePendingQuestion(session: VoiceSession): string | undefined {
  if (!session.pending_question_id) return undefined;
  const consumed = session.pending_question_id;
  if (!session.consumed_question_ids.includes(consumed)) {
    session.consumed_question_ids.push(consumed);
  }
  session.pending_question_id = null;
  return consumed;
}

function findConsumedQuestionOwner(ledger: VoiceSessionLedger, questionId: string): VoiceSession | undefined {
  return Object.values(ledger.sessions).find((s) => s.consumed_question_ids.includes(questionId));
}

function findPendingQuestionOwner(ledger: VoiceSessionLedger, questionId: string): VoiceSession | undefined {
  return Object.values(ledger.sessions).find((s) => s.pending_question_id === questionId);
}

function expireIfNeeded(session: VoiceSession, nowMs: number): boolean {
  if (
    session.state === 'awaiting_clarification' &&
    session.clarification_expires_at_ms !== null &&
    nowMs > session.clarification_expires_at_ms
  ) {
    consumePendingQuestion(session);
    session.state = 'expired';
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
): { ok: true; target: VoiceSession | null } | { ok: false; code: IntakeRejectCode; reason: string; session?: VoiceSession; dirty?: boolean } {
  const qId = envelope.reply_to_question_id;
  const sId = envelope.session_id;

  if (qId) {
    const alreadyUsed = findConsumedQuestionOwner(ledger, qId);
    if (alreadyUsed) {
      return { ok: false, code: 'VOICE_QUESTION_ALREADY_USED', reason: `Question ${qId} has already been consumed.`, session: alreadyUsed };
    }
    const owner = findPendingQuestionOwner(ledger, qId);
    if (!owner || owner.chat_id !== envelope.chat_id) {
      return { ok: false, code: 'VOICE_QUESTION_MISMATCH', reason: `Unknown or cross-chat question ${qId}.` };
    }
    if (sId && owner.session_id !== sId) {
      return { ok: false, code: 'VOICE_QUESTION_MISMATCH', reason: `Question ${qId} does not belong to session ${sId}.` };
    }
    if (expireIfNeeded(owner, nowMs)) {
      return { ok: false, code: 'VOICE_CLARIFY_EXPIRED', reason: `Clarification window expired for session ${owner.session_id}.`, session: owner, dirty: true };
    }
    return { ok: true, target: owner };
  }

  if (sId) {
    const session = ledger.sessions[sId];
    if (!session || session.chat_id !== envelope.chat_id) {
      return { ok: false, code: 'VOICE_UNKNOWN_SESSION', reason: `Session ${sId} not found for chat ${envelope.chat_id}.` };
    }
    if (expireIfNeeded(session, nowMs)) {
      return { ok: false, code: 'VOICE_CLARIFY_EXPIRED', reason: `Clarification window expired for session ${session.session_id}.`, session, dirty: true };
    }
    if (TERMINAL_STATES.has(session.state)) {
      const code: IntakeRejectCode = session.state === 'expired' ? 'VOICE_CLARIFY_EXPIRED' : 'VOICE_SESSION_CLOSED';
      return { ok: false, code, reason: `Session ${session.session_id} is closed (${session.state}).`, session };
    }
    return { ok: true, target: session };
  }

  const openInChat = Object.values(ledger.sessions).filter(
    (s) => s.chat_id === envelope.chat_id && !TERMINAL_STATES.has(s.state),
  );
  if (openInChat.length > 1) {
    return {
      ok: false,
      code: 'VOICE_AMBIGUOUS_SESSION',
      reason: `Chat ${envelope.chat_id} has ${openInChat.length} active sessions; explicit session_id or reply_to_question_id binding is required.`,
    };
  }
  if (openInChat.length === 1) {
    const sole = openInChat[0];
    if (expireIfNeeded(sole, nowMs)) {
      if (startNewSession && envelope.media_kind === 'voice_note') return { ok: true, target: null };
      return { ok: false, code: 'VOICE_CLARIFY_EXPIRED', reason: `Clarification window expired for session ${sole.session_id}.`, session: sole, dirty: true };
    }
    if (startNewSession && envelope.media_kind === 'voice_note' && sole.state !== 'awaiting_clarification') {
      return { ok: true, target: null };
    }
    return { ok: true, target: sole };
  }
  return { ok: true, target: null };
}

function handleTargetSession(
  ledgerPath: string,
  ledger: VoiceSessionLedger,
  target: VoiceSession,
  envelope: VoiceEnvelope,
  opts: AdmitEnvelopeOptions,
  nowMs: number,
): AdmitEnvelopeResult {
  const isCancel = (envelope.media_kind === 'text' || envelope.media_kind === 'callback_tap') &&
    typeof envelope.text === 'string' &&
    isCancelCommand(envelope.text);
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
        return {
          ok: false,
          code: 'VOICE_QUESTION_MISMATCH',
          reason: 'Tap/text clarification reply must explicitly bind matching pending_question_id.',
          launchesBuild: false,
          session: target,
        };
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
    return {
      ok: false,
      code: 'VOICE_NON_VOICE_MEDIA',
      reason: `Unsupported media_kind ${envelope.media_kind} during awaiting_clarification.`,
      launchesBuild: false,
      session: target,
    };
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

export function admitVoiceEnvelope(
  ledgerPath: string,
  rawEnvelope: Partial<VoiceEnvelope>,
  opts: AdmitEnvelopeOptions,
): AdmitEnvelopeResult {
  const ledger = loadVoiceLedger(ledgerPath);
  const basic = validateEnvelopeBasics(rawEnvelope, opts.hmacKey, ledger);
  if (!basic.ok) return { ...basic, launchesBuild: false };
  const envelope = basic.envelope;
  const nowMs = opts.nowMs ?? envelope.sent_at_ms;

  const resolved = resolveTargetSession(ledger, envelope, nowMs, opts.startNewSession === true);
  if (!resolved.ok) {
    if (resolved.dirty) saveVoiceLedger(ledgerPath, ledger);
    return { ok: false, code: resolved.code, reason: resolved.reason, launchesBuild: false, session: resolved.session };
  }

  if (resolved.target) {
    return handleTargetSession(ledgerPath, ledger, resolved.target, envelope, opts, nowMs);
  }

  const voiceCheck = validateVoiceNotePayload(envelope, opts.audioBytes, opts.audioPath);
  if (!voiceCheck.ok) return { ...voiceCheck, launchesBuild: false };

  const sessionId = `vs_${crypto.randomBytes(8).toString('hex')}`;
  const session: VoiceSession = {
    session_id: sessionId,
    chat_id: envelope.chat_id,
    state: 'pending_intent',
    created_at_ms: nowMs,
    updated_at_ms: nowMs,
    last_update_id: envelope.update_id,
    last_message_id: envelope.message_id,
    clarifications_used: 0,
    max_clarifications: opts.maxClarifications ?? DEFAULT_MAX_CLARIFICATIONS,
    pending_question_id: null,
    clarification_question: null,
    clarification_asked_at_ms: null,
    clarification_expires_at_ms: null,
    consumed_question_ids: [],
    builds_launched: 0,
    intent: null,
  };
  ledger.sessions[sessionId] = session;
  recordLedgerWatermark(ledger, envelope);
  saveVoiceLedger(ledgerPath, ledger);
  return { ok: true, action: 'new_session', session, launchesBuild: false };
}

export function recordSessionIntent(
  ledgerPath: string,
  sessionId: string,
  spec: IntentSpec,
  opts: RecordIntentOptions = {},
): RecordIntentResult {
  const ledger = loadVoiceLedger(ledgerPath);
  const session = ledger.sessions[sessionId];
  if (!session) {
    return { ok: false, code: 'VOICE_UNKNOWN_SESSION', reason: `Session ${sessionId} not found.`, launchesBuild: false };
  }
  if (TERMINAL_STATES.has(session.state)) {
    return { ok: false, code: 'VOICE_SESSION_CLOSED', reason: `Session ${sessionId} is closed (${session.state}).`, launchesBuild: false, session };
  }
  const nowMs = opts.nowMs ?? Date.now();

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
    return {
      ok: false,
      code: 'VOICE_CLARIFY_EXHAUSTED',
      reason: `Clarification budget exhausted (${session.clarifications_used}/${session.max_clarifications}); 0 builds launched.`,
      launchesBuild: false,
      session,
    };
  }

  const ttlMs = opts.clarificationTtlMs ?? DEFAULT_CLARIFICATION_TTL_MS;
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
  return {
    ok: true,
    state: 'awaiting_clarification',
    launchesBuild: false,
    questionId,
    question,
    expiresAtMs: session.clarification_expires_at_ms,
    session,
  };
}
