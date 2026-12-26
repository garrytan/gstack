import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import {
  abortPendingIntent,
  admitVoiceEnvelope,
  closeVoiceSession,
  computeAudioSha256,
  loadVoiceLedger,
  recordSessionIntent,
  signVoiceEnvelope,
  verifyVoiceEnvelopeSignature,
  type IntakeRejectCode,
  type UnsignedVoiceEnvelope,
  type VoiceEnvelope,
} from '../lib/voice-preview/intake';
import { applyFollowUpIntent, parseIntent, resolveClarification } from '../lib/voice-preview/intent';
import {
  buildLocalOnnxWorkerEnv,
  buildLocalOnnxWorkerScript,
  buildSubprocessEnv,
  createPcm16MonoWavBuffer,
  detectAudioContainerFormat,
  parsePcm16MonoWavToFloat32,
  resolveTransformersModuleUrl,
  transcodeTo16kMonoPcm,
  transcribeVoiceAudio,
} from '../lib/voice-preview/stt';

let tmpDir = '';
let ledgerPath = '';
let signingKey: Buffer = Buffer.alloc(0);
let nextUpdateId = 100;
let nextMessageId = 1000;

const SAMPLE_AUDIO = Buffer.from('OggS-synthetic-ogg-opus-voice-note-payload-v1');
const SAMPLE_SHA256 = computeAudioSha256(SAMPLE_AUDIO);
const FFMPEG_AVAILABLE = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 5_000 }).status === 0;

function fakeTransformers(runtimeDir: string): void {
  const dir = path.join(runtimeDir, 'node_modules', '@huggingface', 'transformers');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@huggingface/transformers', type: 'module', exports: './index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function pipeline() {}\n');
}

function makeUnsignedVoice(overrides: Partial<UnsignedVoiceEnvelope> = {}): UnsignedVoiceEnvelope {
  nextUpdateId += 1;
  nextMessageId += 1;
  return {
    schema_version: 1, update_id: nextUpdateId, chat_id: 'chat-owner-1', message_id: nextMessageId,
    sent_at_ms: 1_700_000_000_000 + nextUpdateId * 1000, media_kind: 'voice_note',
    sender_id: 'owner-42', sender_verified_owner: true, is_forwarded: false, is_quoted: false,
    voice_provenance: { source: 'mobile_voice_note', mime_type: 'audio/ogg; codecs=opus', duration_seconds: 4.2 },
    audio_sha256: SAMPLE_SHA256,
    ...overrides,
  };
}

function makeSignedVoice(overrides: Partial<UnsignedVoiceEnvelope> = {}): VoiceEnvelope {
  return signVoiceEnvelope(makeUnsignedVoice(overrides), signingKey);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-voice-intake-'));
  ledgerPath = path.join(tmpDir, 'intake-ledger.json');
  signingKey = crypto.randomBytes(32);
  nextUpdateId = 100;
  nextMessageId = 1000;
});

afterEach(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

describe('voice intake: fail-closed admission negative controls', () => {
  test('rejects unsigned envelope with VOICE_ENVELOPE_UNSIGNED', () => {
    const res = admitVoiceEnvelope(ledgerPath, makeUnsignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VOICE_ENVELOPE_UNSIGNED');
    expect(res.launchesBuild).toBe(false);
    expect(Object.keys(loadVoiceLedger(ledgerPath).sessions)).toHaveLength(0);
  });

  test('rejects bad HMAC (tampered field, wrong key, malformed hex, injected __proto__) with VOICE_ENVELOPE_BAD_HMAC', () => {
    const valid = makeSignedVoice();
    const r1 = admitVoiceEnvelope(ledgerPath, { ...valid, sender_id: 'attacker-99' }, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('VOICE_ENVELOPE_BAD_HMAC');

    const r2 = admitVoiceEnvelope(ledgerPath, valid, { hmacKey: crypto.randomBytes(32), audioBytes: SAMPLE_AUDIO });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('VOICE_ENVELOPE_BAD_HMAC');

    expect(verifyVoiceEnvelopeSignature({ ...valid, hmac_sha256: 'not-valid-hex' }, signingKey).ok).toBe(false);

    const protoTampered = JSON.parse(JSON.stringify(valid).replace('{', '{"__proto__":{"polluted":true},')) as VoiceEnvelope;
    expect(verifyVoiceEnvelopeSignature(protoTampered, signingKey).ok).toBe(false);
  });

  test('rejects mismatched or missing audio_sha256 with VOICE_AUDIO_HASH_MISMATCH', () => {
    const env = makeSignedVoice();
    const r1 = admitVoiceEnvelope(ledgerPath, env, { hmacKey: signingKey, audioBytes: Buffer.from('tampered-bytes') });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('VOICE_AUDIO_HASH_MISMATCH');
    const r2 = admitVoiceEnvelope(ledgerPath, env, { hmacKey: signingKey });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('VOICE_AUDIO_HASH_MISMATCH');
  });

  test('rejects non-owner, forwarded, quoted, and omitted/non-boolean flags fail-closed', () => {
    const nonOwner = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ sender_verified_owner: false }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(nonOwner.ok).toBe(false);
    if (!nonOwner.ok) expect(nonOwner.code).toBe('VOICE_SENDER_NOT_OWNER');

    const fwd = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ is_forwarded: true }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(fwd.ok).toBe(false);
    if (!fwd.ok) expect(fwd.code).toBe('VOICE_MESSAGE_FORWARDED');

    const quoted = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ is_quoted: true }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(quoted.ok).toBe(false);
    if (!quoted.ok) expect(quoted.code).toBe('VOICE_MESSAGE_QUOTED');

    const rawMissingFlags = makeUnsignedVoice();
    const missingFwd = { ...rawMissingFlags } as Partial<UnsignedVoiceEnvelope>;
    delete missingFwd.is_forwarded;
    const signedMissing = signVoiceEnvelope(missingFwd as UnsignedVoiceEnvelope, signingKey);
    const rMissing = admitVoiceEnvelope(ledgerPath, signedMissing, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(rMissing.ok).toBe(false);
    if (!rMissing.ok) expect(rMissing.code).toBe('VOICE_ENVELOPE_INVALID');

    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    if (!init.ok) throw new Error('expected initial admission');
    const rec = recordSessionIntent(ledgerPath, init.session.session_id, parseIntent('export the report'));
    if (!rec.ok || rec.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    const quotedReply = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ is_quoted: true, reply_to_question_id: rec.questionId }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(quotedReply.ok).toBe(false);
    if (!quotedReply.ok) expect(quotedReply.code).toBe('VOICE_MESSAGE_QUOTED');
  });

  test('rejects non-voice media (.mp3, document, text, .m3u8) and invalid/missing voice provenance', () => {
    const cases: Array<[Partial<UnsignedVoiceEnvelope>, IntakeRejectCode]> = [
      [{ media_kind: 'audio_file', voice_provenance: { source: 'upload', mime_type: 'audio/mpeg', duration_seconds: 5, filename: 'clip.mp3' } }, 'VOICE_NON_VOICE_MEDIA'],
      [{ media_kind: 'document', voice_provenance: undefined }, 'VOICE_NON_VOICE_MEDIA'],
      [{ media_kind: 'text', text: 'add CSV export', voice_provenance: undefined, audio_sha256: undefined }, 'VOICE_NON_VOICE_MEDIA'],
      [{ media_kind: 'voice_note', voice_provenance: { source: 'upload', mime_type: 'audio/mpeg', duration_seconds: 5, filename: 'clip.mp3' } }, 'VOICE_NON_VOICE_MEDIA'],
      [{ media_kind: 'voice_note', voice_provenance: { source: 'mobile', mime_type: 'audio/ogg', duration_seconds: 5, filename: 'playlist.m3u8' } }, 'VOICE_NON_VOICE_MEDIA'],
      [{ voice_provenance: undefined }, 'VOICE_MISSING_PROVENANCE'],
      [{ voice_provenance: { source: 'mobile', mime_type: 'audio/ogg', duration_seconds: 0 } }, 'VOICE_MISSING_PROVENANCE'],
      [{ voice_provenance: { source: 'mobile', mime_type: 'audio/ogg', duration_seconds: 5, filename: 123 as unknown as string } }, 'VOICE_MISSING_PROVENANCE'],
    ];
    for (const [override, expectedCode] of cases) {
      const res = admitVoiceEnvelope(ledgerPath, makeSignedVoice(override), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe(expectedCode);
    }
  });

  test('rejects duplicate update_id, stale message_id per chat, and prototype key lookups', () => {
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ update_id: 500, message_id: 2000, chat_id: 'chat-a' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO }).ok).toBe(true);
    const dup = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ update_id: 500, message_id: 2001, chat_id: 'chat-a' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe('VOICE_DUPLICATE_UPDATE_ID');

    for (const msgId of [2000, 1999]) {
      const stale = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ message_id: msgId, chat_id: 'chat-a' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.code).toBe('VOICE_STALE_MESSAGE_ID');
    }
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ message_id: 10, chat_id: 'chat-b' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO }).ok).toBe(true);

    const protoChat = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: '__proto__' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(protoChat.ok).toBe(false);
    if (!protoChat.ok) expect(protoChat.code).toBe('VOICE_ENVELOPE_INVALID');

    for (const badId of ['__proto__', 'toString', 'constructor']) {
      const protoRec = recordSessionIntent(ledgerPath, badId, parseIntent('add CSV export for filtered rows only'));
      expect(protoRec.ok).toBe(false);
      expect(protoRec.launchesBuild).toBe(false);
      expect(('builds_launched' in Object.prototype)).toBe(false);
    }
  });

  test('rejects cross-chat session/question hijacking and consumed-question IDOR without leaking session', () => {
    const t0 = 1_700_050_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-owner-a' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const rec = recordSessionIntent(ledgerPath, init.session.session_id, parseIntent('export the report'), { nowMs: t0 });
    if (!rec.ok || rec.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');

    const crossSession = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-owner-b', session_id: init.session.session_id }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 1000 });
    expect(crossSession.ok).toBe(false);
    if (!crossSession.ok) { expect(crossSession.code).toBe('VOICE_UNKNOWN_SESSION'); expect(crossSession.session).toBeUndefined(); }

    const crossPending = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-owner-b', media_kind: 'callback_tap', reply_to_question_id: rec.questionId, text: 'CSV', voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey, nowMs: t0 + 2000 });
    expect(crossPending.ok).toBe(false);
    if (!crossPending.ok) { expect(crossPending.code).toBe('VOICE_QUESTION_MISMATCH'); expect(crossPending.session).toBeUndefined(); }

    const ownConsume = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-owner-a', media_kind: 'callback_tap', reply_to_question_id: rec.questionId, text: 'CSV, filtered rows only', voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey, nowMs: t0 + 3000 });
    expect(ownConsume.ok).toBe(true);

    const crossConsumed = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-owner-b', media_kind: 'callback_tap', reply_to_question_id: rec.questionId, text: 'CSV', voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey, nowMs: t0 + 4000 });
    expect(crossConsumed.ok).toBe(false);
    if (!crossConsumed.ok) { expect(crossConsumed.code).toBe('VOICE_QUESTION_MISMATCH'); expect(crossConsumed.session).toBeUndefined(); }
  });

  test('handles multi-session ambiguity, startNewSession recovery, closeVoiceSession, and abortPendingIntent', () => {
    const t0 = 1_700_060_000_000;
    const a1 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-m' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!a1.ok) throw new Error('expected s1');
    const midCrash = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-m' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 1000 });
    expect(midCrash.ok).toBe(false);
    if (!midCrash.ok) expect(midCrash.code).toBe('VOICE_SESSION_NOT_PENDING');

    const aborted = abortPendingIntent(ledgerPath, a1.session.session_id, { nowMs: t0 + 2000 });
    expect(aborted.ok).toBe(true);
    if (aborted.ok) expect(aborted.session.state).toBe('closed');

    const s1 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-m' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 3000 });
    if (!s1.ok) throw new Error('expected s1');
    recordSessionIntent(ledgerPath, s1.session.session_id, parseIntent('add CSV export for filtered rows only'), { nowMs: t0 + 3000 });

    const s2 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-m' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 4000, startNewSession: true });
    if (!s2.ok) throw new Error('expected s2');
    recordSessionIntent(ledgerPath, s2.session.session_id, parseIntent('add JSON export for all rows'), { nowMs: t0 + 4000 });

    const ambig = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-m' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 5000 });
    expect(ambig.ok).toBe(false);
    if (!ambig.ok) expect(ambig.code).toBe('VOICE_AMBIGUOUS_SESSION');

    const s3 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-m' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 6000, startNewSession: true });
    expect(s3.ok).toBe(true);
    if (s3.ok) expect(closeVoiceSession(ledgerPath, s3.session.session_id, { nowMs: t0 + 7000 }).ok).toBe(true);
  });

  test('returns VOICE_LEDGER_CORRUPT fail-closed on malformed ledger JSON or shallow session entries', () => {
    fs.writeFileSync(ledgerPath, '{bad json');
    const r1 = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('VOICE_LEDGER_CORRUPT');

    fs.writeFileSync(ledgerPath, JSON.stringify({ schema_version: 1, seen_update_ids: [], last_message_id_by_chat: {}, sessions: { s1: { session_id: 's1' } } }));
    const r2 = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('VOICE_LEDGER_CORRUPT');

    const missingExp = { schema_version: 1, seen_update_ids: [], last_message_id_by_chat: {}, sessions: { s1: { session_id: 's1', chat_id: 'c1', state: 'awaiting_clarification', created_at_ms: 1, updated_at_ms: 1, last_update_id: 1, last_message_id: 1, clarifications_used: 1, max_clarifications: 1, pending_question_id: 'vq_1', clarification_question: '?', clarification_asked_at_ms: 1, clarification_expires_at_ms: null, consumed_question_ids: [], builds_launched: 0, intent: null } } };
    fs.writeFileSync(ledgerPath, JSON.stringify(missingExp));
    const r3 = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.code).toBe('VOICE_LEDGER_CORRUPT');

    fs.rmSync(ledgerPath, { force: true });
    if (process.platform !== 'win32') {
      const symAudio = path.join(tmpDir, 'link.ogg');
      const realAudio = path.join(tmpDir, 'real.ogg');
      fs.writeFileSync(realAudio, SAMPLE_AUDIO);
      fs.symlinkSync(realAudio, symAudio);
      const rSym = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioPath: symAudio });
      expect(rSym.ok).toBe(false);
      if (!rSym.ok) expect(rSym.code).toBe('VOICE_AUDIO_HASH_MISMATCH');
      fs.symlinkSync('/nonexistent-lock-target', `${ledgerPath}.lock`);
      expect(() => admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO })).toThrow(/lock/i);
      fs.unlinkSync(`${ledgerPath}.lock`);

      const staleSymDate = new Date(Date.now() - 60_000);
      fs.writeFileSync(`${ledgerPath}.lock`, JSON.stringify({ pid: 999999, token: 'stale-owner', acquired_at_ms: staleSymDate.getTime() }));
      fs.utimesSync(`${ledgerPath}.lock`, staleSymDate, staleSymDate);
      fs.symlinkSync('/nonexistent-reclaim-target', `${ledgerPath}.lock.reclaim`);
      expect(() => admitVoiceEnvelope(ledgerPath, makeSignedVoice({ update_id: 98, message_id: 98 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO })).toThrow(/lock/i);
      expect(fs.existsSync(`${ledgerPath}.lock`)).toBe(true);
      fs.unlinkSync(`${ledgerPath}.lock.reclaim`);
      fs.unlinkSync(`${ledgerPath}.lock`);
    }

    const staleDate = new Date(Date.now() - 60_000);
    fs.writeFileSync(`${ledgerPath}.lock`, JSON.stringify({ pid: 999999, token: 'stale-owner', acquired_at_ms: staleDate.getTime() }));
    fs.utimesSync(`${ledgerPath}.lock`, staleDate, staleDate);
    const reclaimed = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ update_id: 99, message_id: 99 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(reclaimed.ok).toBe(true);
    expect(fs.existsSync(`${ledgerPath}.lock`)).toBe(false);
    expect(fs.existsSync(`${ledgerPath}.lock.reclaim`)).toBe(false);

    fs.writeFileSync(ledgerPath, JSON.stringify({ schema_version: 1, min_update_id_watermark: 500, seen_update_ids: [], last_message_id_by_chat: {}, sessions: {} }));
    const rWm = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ update_id: 500 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(rWm.ok).toBe(false);
    if (!rWm.ok) expect(rWm.code).toBe('VOICE_DUPLICATE_UPDATE_ID');
  });
});

describe('voice intake: clarification state machine, single-use questions, cancel, TTL, exhaustion', () => {
  test('recordSessionIntent enforces pending_intent precondition and rejects duplicate or premature builds', () => {
    const t0 = 1_700_090_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const clear = parseIntent('add CSV export for filtered rows only');
    const r1 = recordSessionIntent(ledgerPath, init.session.session_id, clear, { nowMs: t0 });
    expect(r1.ok && r1.state === 'ready_for_build' && r1.launchesBuild).toBe(true);

    const dupBuild = recordSessionIntent(ledgerPath, init.session.session_id, clear, { nowMs: t0 + 1000 });
    expect(dupBuild.ok).toBe(false);
    expect(dupBuild.launchesBuild).toBe(false);
    if (!dupBuild.ok) expect(dupBuild.code).toBe('VOICE_SESSION_NOT_PENDING');
    expect(loadVoiceLedger(ledgerPath).sessions[init.session.session_id].builds_launched).toBe(1);

    const init2 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-clarify-guard' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init2.ok) throw new Error('expected admission');
    recordSessionIntent(ledgerPath, init2.session.session_id, parseIntent('export the report'), { nowMs: t0, clarificationTtlMs: 30_000 });

    const premature = recordSessionIntent(ledgerPath, init2.session.session_id, clear, { nowMs: t0 + 5_000 });
    expect(premature.ok).toBe(false);
    if (!premature.ok) expect(premature.code).toBe('VOICE_SESSION_NOT_PENDING');

    const expiredDirect = recordSessionIntent(ledgerPath, init2.session.session_id, clear, { nowMs: t0 + 31_000 });
    expect(expiredDirect.ok).toBe(false);
    if (!expiredDirect.ok) expect(expiredDirect.code).toBe('VOICE_CLARIFY_EXPIRED');
    expect(loadVoiceLedger(ledgerPath).sessions[init2.session.session_id].builds_launched).toBe(0);
  });

  test('ambiguous note asks ONCE and bound voice reply resumes and atomically consumes pending_question_id', () => {
    const t0 = 1_700_100_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ sent_at_ms: t0 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const spec1 = parseIntent('export the report');
    const rec1 = recordSessionIntent(ledgerPath, init.session.session_id, spec1, { nowMs: t0, clarificationTtlMs: 60_000 });
    if (!rec1.ok || rec1.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    expect(rec1.launchesBuild).toBe(false);
    const questionId = rec1.questionId;

    const adm2 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ reply_to_question_id: questionId }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 5_000 });
    expect(adm2.ok).toBe(true);
    if (!adm2.ok) throw new Error('expected bound voice clarification');
    expect(adm2.action).toBe('clarification_reply');
    expect(adm2.consumedQuestionId).toBe(questionId);

    const resolved = resolveClarification(spec1, 'CSV, filtered rows only', { clarificationsUsed: 1, maxClarifications: 1 });
    if (!resolved.ok) throw new Error('expected resolved clarification');
    const rec2 = recordSessionIntent(ledgerPath, adm2.session.session_id, resolved.spec, { nowMs: t0 + 5_000 });
    expect(rec2.ok && rec2.state === 'ready_for_build' && rec2.launchesBuild).toBe(true);

    const reuseRes = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ reply_to_question_id: questionId }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 8_000 });
    expect(reuseRes.ok).toBe(false);
    if (!reuseRes.ok) expect(reuseRes.code).toBe('VOICE_QUESTION_ALREADY_USED');
  });

  test('bound tap/text reply resumes awaiting_clarification and rejects empty/unbound/wrong-session replies with 0 builds', () => {
    const t0 = 1_700_200_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const spec1 = parseIntent('send me that list');
    const rec1 = recordSessionIntent(ledgerPath, init.session.session_id, spec1, { nowMs: t0, clarificationTtlMs: 60_000 });
    if (!rec1.ok || rec1.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');

    const rUnbound = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ media_kind: 'text', text: 'CSV, filtered rows only', voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey, nowMs: t0 + 2_000 });
    expect(rUnbound.ok).toBe(false);
    if (!rUnbound.ok) expect(rUnbound.code).toBe('VOICE_QUESTION_MISMATCH');

    const rEmpty = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ media_kind: 'callback_tap', reply_to_question_id: rec1.questionId, text: '   ', voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey, nowMs: t0 + 2_500 });
    expect(rEmpty.ok).toBe(false);
    if (!rEmpty.ok) expect(rEmpty.code).toBe('VOICE_ENVELOPE_INVALID');

    const rWrong = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ media_kind: 'callback_tap', session_id: 'vs_wrong', reply_to_question_id: rec1.questionId, text: 'format=csv;scope=filtered_only', voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey, nowMs: t0 + 3_000 });
    expect(rWrong.ok).toBe(false);
    if (!rWrong.ok) expect(rWrong.code).toBe('VOICE_QUESTION_MISMATCH');
    expect(loadVoiceLedger(ledgerPath).sessions[init.session.session_id].builds_launched).toBe(0);

    const boundTap = makeSignedVoice({ media_kind: 'callback_tap', session_id: init.session.session_id, reply_to_question_id: rec1.questionId, text: 'format=csv;scope=filtered_only', voice_provenance: undefined, audio_sha256: undefined });
    const okTap = admitVoiceEnvelope(ledgerPath, boundTap, { hmacKey: signingKey, nowMs: t0 + 4_000 });
    expect(okTap.ok).toBe(true);
    if (!okTap.ok) throw new Error('expected bound tap reply');
    const resolved = resolveClarification(spec1, boundTap.text ?? '');
    if (!resolved.ok) throw new Error('expected resolved tap intent');
    const rec2 = recordSessionIntent(ledgerPath, okTap.session.session_id, resolved.spec, { nowMs: t0 + 4_000 });
    expect(rec2.ok && rec2.launchesBuild).toBe(true);
  });

  test('explicit Cancel, TTL expiry (including default Date.now clock), and VOICE_CLARIFY_EXHAUSTED launch 0 builds', () => {
    const t0 = 1_700_300_000_000;
    const i1 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-cancel' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!i1.ok) throw new Error('expected admission');
    const r1 = recordSessionIntent(ledgerPath, i1.session.session_id, parseIntent('make it nicer'), { nowMs: t0 });
    if (!r1.ok || r1.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    const cancelled = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-cancel', media_kind: 'text', text: 'Cancel', reply_to_question_id: r1.questionId, voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey, nowMs: t0 + 1_000 });
    expect(cancelled.ok && cancelled.action === 'cancelled' && !cancelled.launchesBuild && cancelled.session.builds_launched === 0).toBe(true);

    const i2 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-ttl' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!i2.ok) throw new Error('expected admission');
    const r2 = recordSessionIntent(ledgerPath, i2.session.session_id, parseIntent('export the report'), { nowMs: t0, clarificationTtlMs: 30_000 });
    if (!r2.ok || r2.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    const delayedDefaultClock = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-ttl', sent_at_ms: t0 + 1_000, media_kind: 'callback_tap', reply_to_question_id: r2.questionId, text: 'CSV', voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey });
    expect(delayedDefaultClock.ok).toBe(false);
    if (!delayedDefaultClock.ok) expect(delayedDefaultClock.code).toBe('VOICE_CLARIFY_EXPIRED');
    expect(loadVoiceLedger(ledgerPath).sessions[i2.session.session_id].builds_launched).toBe(0);

    const i3 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-exhaust' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!i3.ok) throw new Error('expected admission');
    const spec3 = parseIntent('export the report');
    const r3 = recordSessionIntent(ledgerPath, i3.session.session_id, spec3, { nowMs: t0 });
    if (!r3.ok || r3.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-exhaust', reply_to_question_id: r3.questionId }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 5_000 }).ok).toBe(true);
    const res3 = resolveClarification(spec3, 'sure whatever looks good', { clarificationsUsed: 1, maxClarifications: 1 });
    expect(res3.ok).toBe(false);
    if (!res3.ok) expect(res3.code).toBe('VOICE_CLARIFY_EXHAUSTED');
    const rec3 = recordSessionIntent(ledgerPath, i3.session.session_id, res3.spec, { nowMs: t0 + 5_000 });
    expect(rec3.ok).toBe(false);
    if (!rec3.ok) expect(rec3.code).toBe('VOICE_CLARIFY_EXHAUSTED');
    expect(loadVoiceLedger(ledgerPath).sessions[i3.session.session_id].builds_launched).toBe(0);
  });

  test('follow-up voice edit on active session updates excludedColumns while preserving filtered_only and filters', () => {
    const t0 = 1_700_600_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const rec1 = recordSessionIntent(ledgerPath, init.session.session_id, parseIntent('add CSV export for filtered rows only where status is active'), { nowMs: t0 });
    if (!rec1.ok || rec1.state !== 'ready_for_build') throw new Error('expected ready_for_build');

    const followUp = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 4_000 });
    expect(followUp.ok && followUp.action === 'follow_up_voice').toBe(true);
    if (!followUp.ok) throw new Error('expected follow_up_voice');
    const merged = applyFollowUpIntent(rec1.session.intent, 'remove email');
    const rec2 = recordSessionIntent(ledgerPath, followUp.session.session_id, merged, { nowMs: t0 + 4_000 });
    expect(rec2.ok && rec2.state === 'ready_for_build').toBe(true);
    if (rec2.ok && rec2.state === 'ready_for_build') {
      expect(rec2.session.intent?.excludedColumns).toEqual(['email']);
      expect(rec2.session.intent?.rowScope).toBe('filtered_only');
      expect(rec2.session.intent?.filters).toHaveLength(1);
    }
  });

  test('covers all state-matrix cells for initial/followup pending_intent and awaiting_clarification (cancel, expire, abort, close, sibling isolation)', () => {
    const t0 = 1_700_700_000_000;
    const pInit = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-init-cancel' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!pInit.ok) throw new Error('expected admission');
    const rCancel = recordSessionIntent(ledgerPath, pInit.session.session_id, parseIntent('export all rows — actually wait, cancel'), { nowMs: t0 });
    expect(rCancel.ok && rCancel.state === 'cancelled' && !rCancel.launchesBuild).toBe(true);
    expect(loadVoiceLedger(ledgerPath).sessions[pInit.session.session_id].builds_launched).toBe(0);

    const pInitExp = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-init-exp' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!pInitExp.ok) throw new Error('expected admission');
    const rInitExp = recordSessionIntent(ledgerPath, pInitExp.session.session_id, parseIntent('add CSV export for all rows'), { nowMs: t0 + 400_000 });
    expect(!rInitExp.ok && rInitExp.code === 'VOICE_CLARIFY_EXPIRED').toBe(true);
    expect(loadVoiceLedger(ledgerPath).sessions[pInitExp.session.session_id].state).toBe('expired');

    const pFu = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-fu' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!pFu.ok) throw new Error('expected admission');
    recordSessionIntent(ledgerPath, pFu.session.session_id, parseIntent('add CSV export for filtered rows only'), { nowMs: t0 });
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-fu' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 1_000 }).ok).toBe(true);
    const rFuRec = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-fu', session_id: pFu.session.session_id }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 400_000 });
    expect(rFuRec.ok && rFuRec.action === 'follow_up_voice').toBe(true);
    const rFuAbort = abortPendingIntent(ledgerPath, pFu.session.session_id, { nowMs: t0 + 401_000 });
    expect(rFuAbort.ok && rFuAbort.session.state === 'ready_for_build').toBe(true);
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-fu' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 402_000 }).ok).toBe(true);
    const rFuCancel = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-fu', media_kind: 'text', text: 'Cancel', voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey, nowMs: t0 + 403_000 });
    expect(rFuCancel.ok && rFuCancel.action === 'cancelled' && rFuCancel.session.builds_launched === 1).toBe(true);

    const pFuClose = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-fu-close' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!pFuClose.ok) throw new Error('expected admission');
    recordSessionIntent(ledgerPath, pFuClose.session.session_id, parseIntent('add CSV export for all rows'), { nowMs: t0 });
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-fu-close' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 1_000 }).ok).toBe(true);
    expect(closeVoiceSession(ledgerPath, pFuClose.session.session_id, { nowMs: t0 + 2_000 }).ok).toBe(true);
    expect(loadVoiceLedger(ledgerPath).sessions[pFuClose.session.session_id].state).toBe('closed');
    const afterClose = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-fu-close', session_id: pFuClose.session.session_id }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 3_000 });
    expect(!afterClose.ok && afterClose.code === 'VOICE_SESSION_CLOSED').toBe(true);

    const pUnc = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-unc' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!pUnc.ok) throw new Error('expected admission');
    recordSessionIntent(ledgerPath, pUnc.session.session_id, parseIntent('add CSV export for all rows'), { nowMs: t0 });
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-unc' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 1_000 }).ok).toBe(true);
    const uncClar = recordSessionIntent(ledgerPath, pUnc.session.session_id, parseIntent('make it nicer'), { nowMs: t0 + 1_000, clarificationTtlMs: 60_000 });
    if (!uncClar.ok || uncClar.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    const abClar = abortPendingIntent(ledgerPath, pUnc.session.session_id, { nowMs: t0 + 2_000 });
    expect(!abClar.ok && abClar.code === 'VOICE_SESSION_NOT_PENDING').toBe(true);
    expect(loadVoiceLedger(ledgerPath).sessions[pUnc.session.session_id].pending_question_id).toBe(uncClar.questionId);
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-unc', reply_to_question_id: uncClar.questionId }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 3_000 }).ok).toBe(true);
    const abUnc = abortPendingIntent(ledgerPath, pUnc.session.session_id, { nowMs: t0 + 4_000 });
    expect(abUnc.ok && abUnc.session.state === 'closed').toBe(true);

    const pUncExp = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-unc-exp' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!pUncExp.ok) throw new Error('expected admission');
    recordSessionIntent(ledgerPath, pUncExp.session.session_id, parseIntent('add CSV export for all rows'), { nowMs: t0 });
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-unc-exp' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 1_000 }).ok).toBe(true);
    const uncClar2 = recordSessionIntent(ledgerPath, pUncExp.session.session_id, parseIntent('make it nicer'), { nowMs: t0 + 1_000, clarificationTtlMs: 60_000 });
    if (!uncClar2.ok || uncClar2.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    expect(admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-unc-exp', reply_to_question_id: uncClar2.questionId }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 2_000 }).ok).toBe(true);
    const expUnc = recordSessionIntent(ledgerPath, pUncExp.session.session_id, parseIntent('add CSV export for all rows'), { nowMs: t0 + 400_000 });
    expect(!expUnc.ok && expUnc.code === 'VOICE_CLARIFY_EXPIRED').toBe(true);
    expect(loadVoiceLedger(ledgerPath).sessions[pUncExp.session.session_id].state).toBe('expired');

    const cClose = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-ac-close' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!cClose.ok) throw new Error('expected admission');
    const cRec = recordSessionIntent(ledgerPath, cClose.session.session_id, parseIntent('export the report'), { nowMs: t0 });
    if (!cRec.ok || cRec.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    expect(closeVoiceSession(ledgerPath, cClose.session.session_id, { nowMs: t0 + 1_000 }).ok).toBe(true);
    const tapClosed = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-ac-close', media_kind: 'callback_tap', reply_to_question_id: cRec.questionId, text: 'CSV', voice_provenance: undefined, audio_sha256: undefined }), { hmacKey: signingKey, nowMs: t0 + 2_000 });
    expect(!tapClosed.ok && tapClosed.code === 'VOICE_QUESTION_ALREADY_USED').toBe(true);

    const sib1 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-sib' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!sib1.ok) throw new Error('expected sib1');
    recordSessionIntent(ledgerPath, sib1.session.session_id, parseIntent('add CSV export for all rows'), { nowMs: t0 });
    const sib2 = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'c-sib' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 1_000, startNewSession: true });
    if (!sib2.ok) throw new Error('expected sib2');
    recordSessionIntent(ledgerPath, sib2.session.session_id, parseIntent('export the report'), { nowMs: t0 + 1_000, clarificationTtlMs: 30_000 });
    const lateEnv = makeSignedVoice({ chat_id: 'c-sib' });
    const lateRes = admitVoiceEnvelope(ledgerPath, lateEnv, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 40_000 });
    expect(!lateRes.ok && lateRes.code === 'VOICE_CLARIFY_EXPIRED').toBe(true);
    expect(loadVoiceLedger(ledgerPath).sessions[sib1.session.session_id].state).toBe('ready_for_build');
    const replayLate = admitVoiceEnvelope(ledgerPath, lateEnv, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 41_000 });
    expect(!replayLate.ok && replayLate.code === 'VOICE_DUPLICATE_UPDATE_ID').toBe(true);
  });
});

describe('offline-first STT adapter: recorded fixtures, ffmpeg 16kHz PCM transcode, local ONNX guard', () => {
  test('recorded adapter verifies sha256, rejects null fixtures safely, and reports $0.00 spend', () => {
    const audioFile = path.join(tmpDir, 'note.ogg');
    fs.writeFileSync(audioFile, SAMPLE_AUDIO);
    const manifestPath = path.join(tmpDir, 'fixtures.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ [SAMPLE_SHA256]: { transcript: 'add CSV export for all rows — actually wait, filtered rows only', language: 'en' }, nullKey: null }));

    const ok = transcribeVoiceAudio({ mode: 'recorded', audioPath: audioFile, expectedSha256: SAMPLE_SHA256, fixtureManifestPath: manifestPath });
    expect(ok.ok && ok.externalApiSpendUsd === 0).toBe(true);
    if (ok.ok) { expect(ok.adapter).toBe('recorded'); expect(ok.transcript).toContain('filtered rows only'); }

    const badHash = transcribeVoiceAudio({ mode: 'recorded', audioPath: audioFile, expectedSha256: '0'.repeat(64), fixtureManifestPath: manifestPath });
    expect(badHash.ok).toBe(false);
    if (!badHash.ok) expect(badHash.code).toBe('STT_AUDIO_HASH_MISMATCH');

    const nullFixture = transcribeVoiceAudio({ mode: 'recorded', audioPath: audioFile, expectedSha256: SAMPLE_SHA256, fixtureManifestPath: manifestPath, fixtureKey: 'nullKey', fixtures: { [SAMPLE_SHA256]: null as unknown as string } });
    expect(nullFixture.ok).toBe(false);
    if (!nullFixture.ok) expect(nullFixture.code).toBe('STT_FIXTURE_INVALID');
  });

  test('rejects disguised ffconcat and m3u8 playlists before ffmpeg and reports STT_FFMPEG_MISSING cleanly', () => {
    const fakeOgg = path.join(tmpDir, 'voice.ogg');
    fs.writeFileSync(fakeOgg, 'ffconcat version 1.0\nfile sibling.wav\n');
    expect(detectAudioContainerFormat(fs.readFileSync(fakeOgg))).toBeNull();
    const concatRes = transcodeTo16kMonoPcm(fakeOgg, { timeoutMs: 5_000 });
    expect(concatRes.ok).toBe(false);
    if (!concatRes.ok) expect(concatRes.code).toBe('STT_CONTAINER_UNSUPPORTED');

    const hlsPath = path.join(tmpDir, 'playlist.m3u8');
    fs.writeFileSync(hlsPath, '#EXTM3U\n#EXTINF:1,\n/etc/hosts\n');
    const hlsRes = transcodeTo16kMonoPcm(hlsPath, { timeoutMs: 5_000 });
    expect(hlsRes.ok).toBe(false);
    if (!hlsRes.ok) expect(hlsRes.code).toBe('STT_CONTAINER_UNSUPPORTED');

    const wavFile = path.join(tmpDir, 'input.wav');
    fs.writeFileSync(wavFile, createPcm16MonoWavBuffer(new Float32Array(1600), 16000));
    const missing = transcodeTo16kMonoPcm(wavFile, { ffmpegBin: path.join(tmpDir, 'no-such-ffmpeg'), timeoutMs: 5_000 });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('STT_FFMPEG_MISSING');

    expect(detectAudioContainerFormat(Buffer.from('OggS000000000000'))).toBe('ogg');
    expect(detectAudioContainerFormat(Buffer.from('0000ftypisom0000'))).toBe('mov');
    expect(detectAudioContainerFormat(Buffer.from('caff000000000000'))).toBe('caf');
    expect(detectAudioContainerFormat(Buffer.from('fLaC000000000000'))).toBe('flac');
    expect(detectAudioContainerFormat(Buffer.from('#!AMR\n0000000000'))).toBe('amr');
    expect(detectAudioContainerFormat(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('matroska');
    expect(detectAudioContainerFormat(Buffer.from([0xff, 0xf1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('aac');
    expect(parsePcm16MonoWavToFloat32(createPcm16MonoWavBuffer(new Float32Array(0), 16000))).toBeNull();
  });

  test.skipIf(!FFMPEG_AVAILABLE)('ffmpeg transcodes synthetic 44.1kHz sine and silence WAVs to 16kHz mono PCM', () => {
    const srcRate = 44_100;
    const count = Math.floor(srcRate * 0.5);
    const sine = new Float32Array(count);
    for (let i = 0; i < count; i += 1) sine[i] = 0.6 * Math.sin((2 * Math.PI * 440 * i) / srcRate);
    const sinePath = path.join(tmpDir, 'sine-44k.wav');
    const silencePath = path.join(tmpDir, 'silence-44k.wav');
    fs.writeFileSync(sinePath, createPcm16MonoWavBuffer(sine, srcRate));
    fs.writeFileSync(silencePath, createPcm16MonoWavBuffer(new Float32Array(count), srcRate));

    const sineOut = transcodeTo16kMonoPcm(sinePath, { outputFormat: 'wav', timeoutMs: 15_000 });
    expect(sineOut.ok).toBe(true);
    if (!sineOut.ok) throw new Error(sineOut.reason);
    expect(sineOut.outputPath).toBeNull();
    expect(sineOut.sampleRate).toBe(16_000);
    expect(sineOut.channels).toBe(1);
    expect(sineOut.pcmFloat32.length).toBeGreaterThanOrEqual(7900);
    expect(sineOut.pcmFloat32.length).toBeLessThanOrEqual(8100);
    expect(sineOut.durationSeconds).toBeCloseTo(0.5, 1);
    expect(parsePcm16MonoWavToFloat32(sineOut.bytes)?.sampleRate).toBe(16_000);
    let sineSqSum = 0;
    for (const s of sineOut.pcmFloat32) sineSqSum += s * s;
    expect(Math.sqrt(sineSqSum / sineOut.pcmFloat32.length)).toBeGreaterThan(0.25);

    const silenceOut = transcodeTo16kMonoPcm(silencePath, { outputFormat: 's16le', timeoutMs: 15_000 });
    expect(silenceOut.ok).toBe(true);
    if (!silenceOut.ok) throw new Error(silenceOut.reason);
    let silSqSum = 0;
    for (const s of silenceOut.pcmFloat32) silSqSum += s * s;
    expect(Math.sqrt(silSqSum / silenceOut.pcmFloat32.length)).toBeLessThan(0.001);

    const explicitPcm = path.join(tmpDir, 'out.f32');
    const f32Out = transcodeTo16kMonoPcm(sinePath, { outputFormat: 'f32le', outputPath: explicitPcm, timeoutMs: 15_000 });
    expect(f32Out.ok).toBe(true);
    if (f32Out.ok) {
      expect(f32Out.outputPath).toBe(path.resolve(explicitPcm));
      expect(fs.existsSync(explicitPcm)).toBe(true);
      expect(f32Out.pcmFloat32.length).toBeGreaterThanOrEqual(7900);
    }
  });

  test('local ONNX bridge enforces opt-in, empty-hash rejection, strict env allowlist, chunking, and cwd-independent module URL', () => {
    const wavFile = path.join(tmpDir, 'sample.wav');
    fs.writeFileSync(wavFile, createPcm16MonoWavBuffer(new Float32Array(1600), 16000));

    const denied = transcribeVoiceAudio({ mode: 'local_onnx', allowLocalOnnx: false, audioPath: wavFile });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('STT_LOCAL_OPT_IN_REQUIRED');

    const emptyHash = transcribeVoiceAudio({ mode: 'local_onnx', allowLocalOnnx: true, audioPath: wavFile, expectedSha256: '' });
    expect(emptyHash.ok).toBe(false);
    if (!emptyHash.ok) expect(emptyHash.code).toBe('STT_AUDIO_HASH_MISMATCH');

    const blockedKeys = [
      'GITHUB_TOKEN', 'GH_TOKEN', 'TELEGRAM_BOT_TOKEN', 'VOICE_HMAC_KEY', 'DATABASE_URL',
      'DB_PASSWORD', 'AWS_SESSION_TOKEN', 'NODE_OPTIONS', 'LD_PRELOAD', 'OPENAI_API_KEY', 'HF_TOKEN',
    ];
    const inputEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    for (const k of blockedKeys) inputEnv[k] = 'placeholder';
    const env = buildLocalOnnxWorkerEnv(inputEnv, true);
    for (const k of blockedKeys) expect(env[k]).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HF_HUB_OFFLINE).toBe('1');
    expect(env.TRANSFORMERS_OFFLINE).toBe('1');
    const winInput: NodeJS.ProcessEnv = { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', ComSpec: 'cmd.exe', OPENAI_API_KEY: 'placeholder' };
    const winEnv = buildSubprocessEnv(winInput, 'win32');
    expect(winEnv.Path).toBe('C:\\Windows');
    expect(winEnv.SystemRoot).toBe('C:\\Windows');
    expect(winEnv.ComSpec).toBe('cmd.exe');
    expect(winEnv.OPENAI_API_KEY).toBeUndefined();

    const script = buildLocalOnnxWorkerScript();
    expect(script).toContain('chunk_length_s: 30');
    expect(script).toContain('stride_length_s: 5');
    expect(script).toContain('cfg.transformersModuleUrl');
    const workerFile = path.join(tmpDir, 'onnx-worker.mjs');
    fs.writeFileSync(workerFile, script);
    expect(spawnSync('node', ['--check', workerFile], { encoding: 'utf8', timeout: 10_000 }).status).toBe(0);
  });

  test('the speech package is found where the printed command installs it, and its absence prints that command', () => {
    const runtimeDir = path.join(tmpDir, 'runtime');
    const empty = path.join(tmpDir, 'none');
    expect(() => resolveTransformersModuleUrl(empty, empty)).toThrow(`npm install --prefix "${empty}" @huggingface/transformers@`);
    fakeTransformers(runtimeDir);
    const modUrl = resolveTransformersModuleUrl(runtimeDir);
    expect(modUrl).toContain('/runtime/node_modules/@huggingface/transformers/');
    const importFromTmp = spawnSync('node', ['--input-type=module', '-e', `const m = await import(${JSON.stringify(modUrl)}); if (typeof m.pipeline !== 'function') process.exit(2);`], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 15_000 });
    expect(importFromTmp.status).toBe(0);
  });

  test.skipIf(!FFMPEG_AVAILABLE || process.platform === 'win32')('local ONNX bridge strips seeded env vars and passes resolved module URL offline', () => {
    const wavFile = path.join(tmpDir, 'bridge-input.wav');
    const wavBytes = createPcm16MonoWavBuffer(new Float32Array(3200), 16000);
    fs.writeFileSync(wavFile, wavBytes);
    const mockNode = path.join(tmpDir, 'mock-node.sh');
    fs.writeFileSync(mockNode, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'cat > "' + path.join(tmpDir, 'stdin.json') + '"',
      'test "${HF_HUB_OFFLINE:-}" = "1"',
      'test -z "${TEST_SEEDED_VOICE_SECRET:-}"',
      'printf \'%s\\n\' \'{"ok":true,"text":"add CSV export for filtered rows only","model":"local-mock"}\'',
    ].join('\n') + '\n', { mode: 0o700 });

    const seedVar = 'TEST_SEEDED_VOICE_SECRET';
    const prevSeed = process.env[seedVar];
    const prevRoot = process.env.GSTACK_STATE_ROOT;
    process.env[seedVar] = 'placeholder';
    process.env.GSTACK_STATE_ROOT = path.join(tmpDir, 'state');
    fakeTransformers(path.join(tmpDir, 'state', 'voice-preview', 'runtime'));
    try {
      const res = transcribeVoiceAudio({
        mode: 'local_onnx', allowLocalOnnx: true, audioPath: wavFile,
        expectedSha256: computeAudioSha256(wavBytes), nodeBin: mockNode,
        localFilesOnly: true, ffmpegTimeoutMs: 15_000, workerTimeoutMs: 10_000,
      });
      expect(res.ok && res.externalApiSpendUsd === 0).toBe(true);
      if (res.ok) expect(res.transcript).toBe('add CSV export for filtered rows only');
      const sent = JSON.parse(fs.readFileSync(path.join(tmpDir, 'stdin.json'), 'utf8')) as { localFilesOnly: boolean; transformersModuleUrl: string };
      expect(sent.localFilesOnly).toBe(true);
      expect(sent.transformersModuleUrl.startsWith('file://')).toBe(true);

      const missingNode = transcribeVoiceAudio({ mode: 'local_onnx', allowLocalOnnx: true, audioPath: wavFile, nodeBin: path.join(tmpDir, 'no-such-node') });
      expect(missingNode.ok).toBe(false);
      if (!missingNode.ok) expect(missingNode.code).toBe('STT_LOCAL_NODE_MISSING');

      const badJsonNode = path.join(tmpDir, 'bad-json-node.sh');
      fs.writeFileSync(badJsonNode, '#!/usr/bin/env bash\necho not-json\n', { mode: 0o700 });
      const badJson = transcribeVoiceAudio({ mode: 'local_onnx', allowLocalOnnx: true, audioPath: wavFile, nodeBin: badJsonNode });
      expect(!badJson.ok && badJson.code === 'STT_LOCAL_ONNX_FAILED').toBe(true);
    } finally {
      if (prevSeed === undefined) delete process.env[seedVar];
      else process.env[seedVar] = prevSeed;
      if (prevRoot === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevRoot;
    }

    const failNode = path.join(tmpDir, 'fail-node.sh');
    fs.writeFileSync(failNode, '#!/usr/bin/env bash\nexit 2\n', { mode: 0o700 });
    const failed = transcribeVoiceAudio({ mode: 'local_onnx', allowLocalOnnx: true, audioPath: wavFile, nodeBin: failNode });
    expect(!failed.ok && failed.code === 'STT_LOCAL_ONNX_FAILED').toBe(true);
  });
});
