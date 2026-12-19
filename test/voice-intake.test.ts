import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import {
  admitVoiceEnvelope,
  computeAudioSha256,
  loadVoiceLedger,
  recordSessionIntent,
  signVoiceEnvelope,
  verifyVoiceEnvelopeSignature,
  type UnsignedVoiceEnvelope,
  type VoiceEnvelope,
} from '../lib/voice-preview/intake';
import { applyFollowUpIntent, parseIntent, resolveClarification } from '../lib/voice-preview/intent';
import {
  buildLocalOnnxWorkerEnv,
  buildLocalOnnxWorkerScript,
  createPcm16MonoWavBuffer,
  parsePcm16MonoWavToFloat32,
  transcodeTo16kMonoPcm,
  transcribeVoiceAudio,
} from '../lib/voice-preview/stt';

let tmpDir = '';
let ledgerPath = '';
let signingKey: Buffer = Buffer.alloc(0);
let nextUpdateId = 100;
let nextMessageId = 1000;

const SAMPLE_AUDIO = Buffer.from('synthetic-ogg-opus-voice-note-payload-v1');
const SAMPLE_SHA256 = computeAudioSha256(SAMPLE_AUDIO);
const FFMPEG_AVAILABLE = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 5_000 }).status === 0;

function makeUnsignedVoice(overrides: Partial<UnsignedVoiceEnvelope> = {}): UnsignedVoiceEnvelope {
  nextUpdateId += 1;
  nextMessageId += 1;
  return {
    schema_version: 1,
    update_id: nextUpdateId,
    chat_id: 'chat-owner-1',
    message_id: nextMessageId,
    sent_at_ms: 1_700_000_000_000 + nextUpdateId * 1000,
    media_kind: 'voice_note',
    sender_id: 'owner-42',
    sender_verified_owner: true,
    is_forwarded: false,
    is_quoted: false,
    voice_provenance: {
      source: 'mobile_voice_note',
      mime_type: 'audio/ogg; codecs=opus',
      duration_seconds: 4.2,
    },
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

afterEach(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('voice intake: fail-closed admission negative controls', () => {
  test('rejects unsigned envelope with VOICE_ENVELOPE_UNSIGNED', () => {
    const unsigned = makeUnsignedVoice();
    const res = admitVoiceEnvelope(ledgerPath, unsigned, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VOICE_ENVELOPE_UNSIGNED');
    expect(res.launchesBuild).toBe(false);
    expect(Object.keys(loadVoiceLedger(ledgerPath).sessions)).toHaveLength(0);
  });

  test('rejects bad HMAC (tampered field, wrong key, malformed hex) with VOICE_ENVELOPE_BAD_HMAC', () => {
    const valid = makeSignedVoice();
    const tampered: VoiceEnvelope = { ...valid, sender_id: 'attacker-99' };
    const r1 = admitVoiceEnvelope(ledgerPath, tampered, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('VOICE_ENVELOPE_BAD_HMAC');

    const wrongKey = crypto.randomBytes(32);
    const r2 = admitVoiceEnvelope(ledgerPath, valid, { hmacKey: wrongKey, audioBytes: SAMPLE_AUDIO });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('VOICE_ENVELOPE_BAD_HMAC');

    const badHex: VoiceEnvelope = { ...valid, hmac_sha256: 'not-valid-hex' };
    expect(verifyVoiceEnvelopeSignature(badHex, signingKey).ok).toBe(false);
  });

  test('rejects mismatched or missing audio_sha256 with VOICE_AUDIO_HASH_MISMATCH', () => {
    const env = makeSignedVoice();
    const tamperedBytes = Buffer.from('tampered-audio-bytes');
    const r1 = admitVoiceEnvelope(ledgerPath, env, { hmacKey: signingKey, audioBytes: tamperedBytes });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('VOICE_AUDIO_HASH_MISMATCH');

    const r2 = admitVoiceEnvelope(ledgerPath, env, { hmacKey: signingKey });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('VOICE_AUDIO_HASH_MISMATCH');
    expect(Object.keys(loadVoiceLedger(ledgerPath).sessions)).toHaveLength(0);
  });

  test('rejects non-owner sender with VOICE_SENDER_NOT_OWNER', () => {
    const env = makeSignedVoice({ sender_verified_owner: false, sender_id: 'other-user' });
    const res = admitVoiceEnvelope(ledgerPath, env, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VOICE_SENDER_NOT_OWNER');
  });

  test('rejects forwarded message with VOICE_MESSAGE_FORWARDED', () => {
    const env = makeSignedVoice({ is_forwarded: true });
    const res = admitVoiceEnvelope(ledgerPath, env, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VOICE_MESSAGE_FORWARDED');
  });

  test('rejects quoted third-party message on initial intake and during clarification with VOICE_MESSAGE_QUOTED', () => {
    const env = makeSignedVoice({ is_quoted: true });
    const res = admitVoiceEnvelope(ledgerPath, env, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VOICE_MESSAGE_QUOTED');

    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice(), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    if (!init.ok) throw new Error('expected initial admission');
    const rec = recordSessionIntent(ledgerPath, init.session.session_id, parseIntent('export the report'));
    if (!rec.ok || rec.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    const quotedReply = makeSignedVoice({ is_quoted: true, reply_to_question_id: rec.questionId });
    const r2 = admitVoiceEnvelope(ledgerPath, quotedReply, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('VOICE_MESSAGE_QUOTED');
    expect(loadVoiceLedger(ledgerPath).sessions[init.session.session_id].builds_launched).toBe(0);
  });

  test('rejects cross-chat session_id and reply_to_question_id binding with 0 builds', () => {
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ chat_id: 'chat-owner-a' }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    if (!init.ok) throw new Error('expected initial admission');
    const rec = recordSessionIntent(ledgerPath, init.session.session_id, parseIntent('export the report'));
    if (!rec.ok || rec.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');

    const crossSession = makeSignedVoice({ chat_id: 'chat-owner-b', session_id: init.session.session_id });
    const r1 = admitVoiceEnvelope(ledgerPath, crossSession, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('VOICE_UNKNOWN_SESSION');

    const crossQuestion = makeSignedVoice({
      chat_id: 'chat-owner-b',
      media_kind: 'callback_tap',
      reply_to_question_id: rec.questionId,
      text: 'CSV, filtered rows only',
      voice_provenance: undefined,
      audio_sha256: undefined,
    });
    const r2 = admitVoiceEnvelope(ledgerPath, crossQuestion, { hmacKey: signingKey });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('VOICE_QUESTION_MISMATCH');
    expect(loadVoiceLedger(ledgerPath).sessions[init.session.session_id].builds_launched).toBe(0);
  });

  test('rejects non-voice initial media (.mp3 audio_file, document, text, spoofed mime) with VOICE_NON_VOICE_MEDIA', () => {
    const mp3Audio = makeSignedVoice({
      media_kind: 'audio_file',
      voice_provenance: { source: 'upload', mime_type: 'audio/mpeg', duration_seconds: 5, filename: 'clip.mp3' },
    });
    const r1 = admitVoiceEnvelope(ledgerPath, mp3Audio, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('VOICE_NON_VOICE_MEDIA');

    const docMsg = makeSignedVoice({ media_kind: 'document', voice_provenance: undefined });
    const r2 = admitVoiceEnvelope(ledgerPath, docMsg, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('VOICE_NON_VOICE_MEDIA');

    const textMsg = makeSignedVoice({ media_kind: 'text', text: 'add CSV export', voice_provenance: undefined, audio_sha256: undefined });
    const r3 = admitVoiceEnvelope(ledgerPath, textMsg, { hmacKey: signingKey });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.code).toBe('VOICE_NON_VOICE_MEDIA');

    const spoofed = makeSignedVoice({
      media_kind: 'voice_note',
      voice_provenance: { source: 'upload', mime_type: 'audio/mpeg', duration_seconds: 5, filename: 'recording.mp3' },
    });
    const r4 = admitVoiceEnvelope(ledgerPath, spoofed, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.code).toBe('VOICE_NON_VOICE_MEDIA');
  });

  test('rejects missing voice provenance with VOICE_MISSING_PROVENANCE', () => {
    const noProv = makeSignedVoice({ voice_provenance: undefined });
    const r1 = admitVoiceEnvelope(ledgerPath, noProv, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('VOICE_MISSING_PROVENANCE');

    const zeroDur = makeSignedVoice({
      voice_provenance: { source: 'mobile_voice_note', mime_type: 'audio/ogg', duration_seconds: 0 },
    });
    const r2 = admitVoiceEnvelope(ledgerPath, zeroDur, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('VOICE_MISSING_PROVENANCE');
  });

  test('rejects duplicate update_id persisted across ledger reloads with VOICE_DUPLICATE_UPDATE_ID', () => {
    const first = makeSignedVoice({ update_id: 500, message_id: 2000 });
    const admitted = admitVoiceEnvelope(ledgerPath, first, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(admitted.ok).toBe(true);

    const replay = makeSignedVoice({ update_id: 500, message_id: 2001 });
    const rejected = admitVoiceEnvelope(ledgerPath, replay, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe('VOICE_DUPLICATE_UPDATE_ID');
  });

  test('rejects stale or equal message_id per chat with VOICE_STALE_MESSAGE_ID', () => {
    const first = makeSignedVoice({ update_id: 600, message_id: 3000, chat_id: 'chat-a' });
    expect(admitVoiceEnvelope(ledgerPath, first, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO }).ok).toBe(true);

    const equalMsg = makeSignedVoice({ update_id: 601, message_id: 3000, chat_id: 'chat-a' });
    const rEq = admitVoiceEnvelope(ledgerPath, equalMsg, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(rEq.ok).toBe(false);
    if (!rEq.ok) expect(rEq.code).toBe('VOICE_STALE_MESSAGE_ID');

    const olderMsg = makeSignedVoice({ update_id: 602, message_id: 2999, chat_id: 'chat-a' });
    const rOld = admitVoiceEnvelope(ledgerPath, olderMsg, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(rOld.ok).toBe(false);
    if (!rOld.ok) expect(rOld.code).toBe('VOICE_STALE_MESSAGE_ID');

    const otherChat = makeSignedVoice({ update_id: 603, message_id: 10, chat_id: 'chat-b' });
    expect(admitVoiceEnvelope(ledgerPath, otherChat, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO }).ok).toBe(true);
  });

  test('rejects ambiguous multi-session follow-up without explicit session/reply binding', () => {
    const e1 = makeSignedVoice({ chat_id: 'chat-multi' });
    const a1 = admitVoiceEnvelope(ledgerPath, e1, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(a1.ok).toBe(true);
    if (!a1.ok) throw new Error('expected first session');
    recordSessionIntent(ledgerPath, a1.session.session_id, parseIntent('add CSV export for filtered rows only'));

    const e2 = makeSignedVoice({ chat_id: 'chat-multi' });
    const a2 = admitVoiceEnvelope(ledgerPath, e2, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, startNewSession: true });
    expect(a2.ok).toBe(true);
    if (!a2.ok) throw new Error('expected second session');
    recordSessionIntent(ledgerPath, a2.session.session_id, parseIntent('export the report'));

    const unbound = makeSignedVoice({ chat_id: 'chat-multi' });
    const ambig = admitVoiceEnvelope(ledgerPath, unbound, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(ambig.ok).toBe(false);
    if (!ambig.ok) expect(ambig.code).toBe('VOICE_AMBIGUOUS_SESSION');

    const bound = makeSignedVoice({ chat_id: 'chat-multi', session_id: a1.session.session_id });
    const ok = admitVoiceEnvelope(ledgerPath, bound, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.session.session_id).toBe(a1.session.session_id);
  });
});

describe('voice intake: clarification state machine, single-use questions, cancel, TTL, exhaustion', () => {
  test('ambiguous note asks ONCE and bound voice reply resumes and atomically consumes pending_question_id', () => {
    const t0 = 1_700_100_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ sent_at_ms: t0 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    expect(init.ok).toBe(true);
    if (!init.ok) throw new Error('expected admission');

    const spec1 = parseIntent('export the report');
    expect(spec1.needsClarification).toBe(true);
    const rec1 = recordSessionIntent(ledgerPath, init.session.session_id, spec1, { nowMs: t0, clarificationTtlMs: 60_000 });
    expect(rec1.ok).toBe(true);
    if (!rec1.ok || rec1.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');
    expect(rec1.launchesBuild).toBe(false);
    expect(rec1.session.builds_launched).toBe(0);
    const questionId = rec1.questionId;

    const voiceReply = makeSignedVoice({ sent_at_ms: t0 + 5_000, reply_to_question_id: questionId });
    const adm2 = admitVoiceEnvelope(ledgerPath, voiceReply, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 5_000 });
    expect(adm2.ok).toBe(true);
    if (!adm2.ok) throw new Error('expected bound voice clarification');
    expect(adm2.action).toBe('clarification_reply');
    expect(adm2.consumedQuestionId).toBe(questionId);

    const resolved = resolveClarification(spec1, 'CSV, filtered rows only', { clarificationsUsed: 1, maxClarifications: 1 });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('expected resolved clarification');
    const rec2 = recordSessionIntent(ledgerPath, adm2.session.session_id, resolved.spec, { nowMs: t0 + 5_000 });
    expect(rec2.ok).toBe(true);
    if (!rec2.ok || rec2.state !== 'ready_for_build') throw new Error('expected ready_for_build');
    expect(rec2.launchesBuild).toBe(true);
    expect(rec2.session.builds_launched).toBe(1);

    const reuse = makeSignedVoice({ sent_at_ms: t0 + 8_000, reply_to_question_id: questionId });
    const reuseRes = admitVoiceEnvelope(ledgerPath, reuse, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 8_000 });
    expect(reuseRes.ok).toBe(false);
    if (!reuseRes.ok) expect(reuseRes.code).toBe('VOICE_QUESTION_ALREADY_USED');
  });

  test('bound tap/text reply resumes awaiting_clarification and rejects unbound or wrong-session replies with 0 builds', () => {
    const t0 = 1_700_200_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ sent_at_ms: t0 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const spec1 = parseIntent('send me that list');
    const rec1 = recordSessionIntent(ledgerPath, init.session.session_id, spec1, { nowMs: t0, clarificationTtlMs: 60_000 });
    if (!rec1.ok || rec1.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');

    const unboundText = makeSignedVoice({
      sent_at_ms: t0 + 2_000,
      media_kind: 'text',
      text: 'CSV, filtered rows only',
      voice_provenance: undefined,
      audio_sha256: undefined,
    });
    const rUnbound = admitVoiceEnvelope(ledgerPath, unboundText, { hmacKey: signingKey, nowMs: t0 + 2_000 });
    expect(rUnbound.ok).toBe(false);
    if (!rUnbound.ok) expect(rUnbound.code).toBe('VOICE_QUESTION_MISMATCH');

    const wrongSession = makeSignedVoice({
      sent_at_ms: t0 + 3_000,
      media_kind: 'callback_tap',
      session_id: 'vs_wrong_session',
      reply_to_question_id: rec1.questionId,
      text: 'format=csv;scope=filtered_only',
      voice_provenance: undefined,
      audio_sha256: undefined,
    });
    const rWrong = admitVoiceEnvelope(ledgerPath, wrongSession, { hmacKey: signingKey, nowMs: t0 + 3_000 });
    expect(rWrong.ok).toBe(false);
    if (!rWrong.ok) expect(rWrong.code).toBe('VOICE_QUESTION_MISMATCH');
    expect(loadVoiceLedger(ledgerPath).sessions[init.session.session_id].builds_launched).toBe(0);

    const boundTap = makeSignedVoice({
      sent_at_ms: t0 + 4_000,
      media_kind: 'callback_tap',
      session_id: init.session.session_id,
      reply_to_question_id: rec1.questionId,
      text: 'format=csv;scope=filtered_only',
      voice_provenance: undefined,
      audio_sha256: undefined,
    });
    const okTap = admitVoiceEnvelope(ledgerPath, boundTap, { hmacKey: signingKey, nowMs: t0 + 4_000 });
    expect(okTap.ok).toBe(true);
    if (!okTap.ok) throw new Error('expected bound tap reply');
    const resolved = resolveClarification(spec1, boundTap.text ?? '');
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('expected resolved tap intent');
    const rec2 = recordSessionIntent(ledgerPath, okTap.session.session_id, resolved.spec, { nowMs: t0 + 4_000 });
    expect(rec2.ok).toBe(true);
    if (rec2.ok) expect(rec2.launchesBuild).toBe(true);
  });

  test('explicit Cancel command cancels awaiting_clarification with 0 builds launched', () => {
    const t0 = 1_700_300_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ sent_at_ms: t0 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const rec1 = recordSessionIntent(ledgerPath, init.session.session_id, parseIntent('make it nicer'), { nowMs: t0 });
    if (!rec1.ok || rec1.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');

    const cancelEnv = makeSignedVoice({
      sent_at_ms: t0 + 1_000,
      media_kind: 'text',
      text: 'Cancel',
      reply_to_question_id: rec1.questionId,
      voice_provenance: undefined,
      audio_sha256: undefined,
    });
    const cancelled = admitVoiceEnvelope(ledgerPath, cancelEnv, { hmacKey: signingKey, nowMs: t0 + 1_000 });
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) {
      expect(cancelled.action).toBe('cancelled');
      expect(cancelled.launchesBuild).toBe(false);
      expect(cancelled.session.state).toBe('cancelled');
      expect(cancelled.session.builds_launched).toBe(0);
    }
  });

  test('clarification TTL expiry fails closed with VOICE_CLARIFY_EXPIRED and 0 builds', () => {
    const t0 = 1_700_400_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ sent_at_ms: t0 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const rec1 = recordSessionIntent(ledgerPath, init.session.session_id, parseIntent('export the report'), { nowMs: t0, clarificationTtlMs: 30_000 });
    if (!rec1.ok || rec1.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');

    const lateReply = makeSignedVoice({
      sent_at_ms: t0 + 31_000,
      media_kind: 'callback_tap',
      reply_to_question_id: rec1.questionId,
      text: 'CSV, filtered rows only',
      voice_provenance: undefined,
      audio_sha256: undefined,
    });
    const res = admitVoiceEnvelope(ledgerPath, lateReply, { hmacKey: signingKey, nowMs: t0 + 31_000 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VOICE_CLARIFY_EXPIRED');
    expect(res.launchesBuild).toBe(false);
    const saved = loadVoiceLedger(ledgerPath).sessions[init.session.session_id];
    expect(saved.state).toBe('expired');
    expect(saved.builds_launched).toBe(0);
  });

  test('second unclear reply returns VOICE_CLARIFY_EXHAUSTED with 0 builds launched', () => {
    const t0 = 1_700_500_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ sent_at_ms: t0 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const spec1 = parseIntent('export the report');
    const rec1 = recordSessionIntent(ledgerPath, init.session.session_id, spec1, { nowMs: t0 });
    if (!rec1.ok || rec1.state !== 'awaiting_clarification') throw new Error('expected awaiting_clarification');

    const vagueReply = makeSignedVoice({ sent_at_ms: t0 + 5_000, reply_to_question_id: rec1.questionId });
    const adm2 = admitVoiceEnvelope(ledgerPath, vagueReply, { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 5_000 });
    expect(adm2.ok).toBe(true);
    const res2 = resolveClarification(spec1, 'sure whatever looks good', { clarificationsUsed: 1, maxClarifications: 1 });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.code).toBe('VOICE_CLARIFY_EXHAUSTED');

    const rec2 = recordSessionIntent(ledgerPath, init.session.session_id, res2.spec, { nowMs: t0 + 5_000 });
    expect(rec2.ok).toBe(false);
    if (!rec2.ok) expect(rec2.code).toBe('VOICE_CLARIFY_EXHAUSTED');
    expect(rec2.launchesBuild).toBe(false);
    const saved = loadVoiceLedger(ledgerPath).sessions[init.session.session_id];
    expect(saved.state).toBe('exhausted');
    expect(saved.builds_launched).toBe(0);
  });

  test('follow-up voice edit on active session updates excludedColumns while preserving filtered_only and filters', () => {
    const t0 = 1_700_600_000_000;
    const init = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ sent_at_ms: t0 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 });
    if (!init.ok) throw new Error('expected admission');
    const spec1 = parseIntent('add CSV export for filtered rows only where status is active');
    const rec1 = recordSessionIntent(ledgerPath, init.session.session_id, spec1, { nowMs: t0 });
    if (!rec1.ok || rec1.state !== 'ready_for_build') throw new Error('expected ready_for_build');

    const followUp = admitVoiceEnvelope(ledgerPath, makeSignedVoice({ sent_at_ms: t0 + 4_000 }), { hmacKey: signingKey, audioBytes: SAMPLE_AUDIO, nowMs: t0 + 4_000 });
    expect(followUp.ok).toBe(true);
    if (!followUp.ok) throw new Error('expected follow_up_voice');
    expect(followUp.action).toBe('follow_up_voice');

    const merged = applyFollowUpIntent(rec1.session.intent!, 'remove email');
    const rec2 = recordSessionIntent(ledgerPath, followUp.session.session_id, merged, { nowMs: t0 + 4_000 });
    expect(rec2.ok).toBe(true);
    if (rec2.ok && rec2.state === 'ready_for_build') {
      expect(rec2.session.intent?.excludedColumns).toEqual(['email']);
      expect(rec2.session.intent?.rowScope).toBe('filtered_only');
      expect(rec2.session.intent?.filters).toHaveLength(1);
    }
  });
});

describe('offline-first STT adapter: recorded fixtures, ffmpeg 16kHz PCM transcode, local ONNX guard', () => {
  test('recorded adapter verifies audio bytes and sha256 and returns deterministic transcript with $0.00 spend', () => {
    const audioFile = path.join(tmpDir, 'note.ogg');
    fs.writeFileSync(audioFile, SAMPLE_AUDIO);
    const manifestPath = path.join(tmpDir, 'fixtures.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        [SAMPLE_SHA256]: {
          transcript: 'add CSV export for all rows — actually wait, filtered rows only',
          language: 'en',
        },
      }),
    );

    const ok = transcribeVoiceAudio({
      mode: 'recorded',
      audioPath: audioFile,
      expectedSha256: SAMPLE_SHA256,
      fixtureManifestPath: manifestPath,
    });
    expect(ok.ok).toBe(true);
    expect(ok.externalApiSpendUsd).toBe(0);
    if (ok.ok) {
      expect(ok.adapter).toBe('recorded');
      expect(ok.audioSha256).toBe(SAMPLE_SHA256);
      expect(ok.transcript).toContain('filtered rows only');
    }

    const badHash = transcribeVoiceAudio({
      mode: 'recorded',
      audioPath: audioFile,
      expectedSha256: '0'.repeat(64),
      fixtureManifestPath: manifestPath,
    });
    expect(badHash.ok).toBe(false);
    if (!badHash.ok) expect(badHash.code).toBe('STT_AUDIO_HASH_MISMATCH');

    const missingFixture = transcribeVoiceAudio({
      mode: 'recorded',
      audioPath: audioFile,
      expectedSha256: SAMPLE_SHA256,
      fixtures: {},
    });
    expect(missingFixture.ok).toBe(false);
    if (!missingFixture.ok) expect(missingFixture.code).toBe('STT_FIXTURE_NOT_FOUND');
  });

  test('ffmpeg helper reports clean STT_FFMPEG_MISSING error when ffmpeg binary is missing', () => {
    const wavFile = path.join(tmpDir, 'input.wav');
    fs.writeFileSync(wavFile, createPcm16MonoWavBuffer(new Float32Array(1600), 16000));
    const missing = transcodeTo16kMonoPcm(wavFile, { ffmpegBin: path.join(tmpDir, 'no-such-ffmpeg'), timeoutMs: 5_000 });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('STT_FFMPEG_MISSING');
  });

  test.skipIf(!FFMPEG_AVAILABLE)('ffmpeg transcodes synthetic 44.1kHz sine and silence WAVs to 16kHz mono PCM', () => {
    const srcRate = 44_100;
    const durationSec = 0.5;
    const count = Math.floor(srcRate * durationSec);
    const sine = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      sine[i] = 0.6 * Math.sin((2 * Math.PI * 440 * i) / srcRate);
    }
    const silence = new Float32Array(count);

    const sinePath = path.join(tmpDir, 'sine-44k.wav');
    const silencePath = path.join(tmpDir, 'silence-44k.wav');
    fs.writeFileSync(sinePath, createPcm16MonoWavBuffer(sine, srcRate));
    fs.writeFileSync(silencePath, createPcm16MonoWavBuffer(silence, srcRate));

    const sineOut = transcodeTo16kMonoPcm(sinePath, { outputFormat: 'wav', timeoutMs: 15_000 });
    expect(sineOut.ok).toBe(true);
    if (!sineOut.ok) throw new Error(sineOut.reason);
    expect(sineOut.sampleRate).toBe(16_000);
    expect(sineOut.channels).toBe(1);
    expect(sineOut.pcmFloat32.length).toBeGreaterThanOrEqual(7900);
    expect(sineOut.pcmFloat32.length).toBeLessThanOrEqual(8100);
    expect(sineOut.durationSeconds).toBeCloseTo(0.5, 1);
    const parsedSine = parsePcm16MonoWavToFloat32(sineOut.bytes);
    expect(parsedSine?.sampleRate).toBe(16_000);
    let sineSqSum = 0;
    for (const s of sineOut.pcmFloat32) sineSqSum += s * s;
    const sineRms = Math.sqrt(sineSqSum / sineOut.pcmFloat32.length);
    expect(sineRms).toBeGreaterThan(0.25);

    const silenceOut = transcodeTo16kMonoPcm(silencePath, { outputFormat: 's16le', timeoutMs: 15_000 });
    expect(silenceOut.ok).toBe(true);
    if (!silenceOut.ok) throw new Error(silenceOut.reason);
    let silSqSum = 0;
    for (const s of silenceOut.pcmFloat32) silSqSum += s * s;
    const silRms = Math.sqrt(silSqSum / silenceOut.pcmFloat32.length);
    expect(silRms).toBeLessThan(0.001);
  });

  test('local ONNX Whisper bridge requires explicit opt-in, strips cloud env keys, and emits valid ESM worker syntax', () => {
    const wavFile = path.join(tmpDir, 'sample.wav');
    fs.writeFileSync(wavFile, createPcm16MonoWavBuffer(new Float32Array(1600), 16000));

    const denied = transcribeVoiceAudio({
      mode: 'local_onnx',
      allowLocalOnnx: false,
      audioPath: wavFile,
    });
    expect(denied.ok).toBe(false);
    expect(denied.externalApiSpendUsd).toBe(0);
    if (!denied.ok) expect(denied.code).toBe('STT_LOCAL_OPT_IN_REQUIRED');

    const env = buildLocalOnnxWorkerEnv({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'placeholder',
      ANTHROPIC_API_KEY: 'placeholder',
      HF_TOKEN: 'placeholder',
    }, true);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.HF_TOKEN).toBeUndefined();
    expect(env.HF_HUB_OFFLINE).toBe('1');
    expect(env.TRANSFORMERS_OFFLINE).toBe('1');

    const workerFile = path.join(tmpDir, 'onnx-worker.mjs');
    fs.writeFileSync(workerFile, buildLocalOnnxWorkerScript());
    const syntaxCheck = spawnSync('node', ['--check', workerFile], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(syntaxCheck.status).toBe(0);
  });

  test.skipIf(!FFMPEG_AVAILABLE)('local ONNX bridge returns STT_LOCAL_NODE_MISSING when nodeBin is unavailable', () => {
    const wavFile = path.join(tmpDir, 'sample-node-missing.wav');
    fs.writeFileSync(wavFile, createPcm16MonoWavBuffer(new Float32Array(1600), 16000));
    const missingNode = transcribeVoiceAudio({
      mode: 'local_onnx',
      allowLocalOnnx: true,
      audioPath: wavFile,
      nodeBin: path.join(tmpDir, 'no-such-node'),
      ffmpegTimeoutMs: 10_000,
      workerTimeoutMs: 5_000,
    });
    expect(missingNode.ok).toBe(false);
    expect(missingNode.externalApiSpendUsd).toBe(0);
    if (!missingNode.ok) expect(missingNode.code).toBe('STT_LOCAL_NODE_MISSING');
  });

  test.skipIf(!FFMPEG_AVAILABLE || process.platform === 'win32')('local ONNX bridge executes isolated worker protocol offline with stripped env', () => {
    const wavFile = path.join(tmpDir, 'bridge-input.wav');
    const wavBytes = createPcm16MonoWavBuffer(new Float32Array(3200), 16000);
    fs.writeFileSync(wavFile, wavBytes);
    const mockNode = path.join(tmpDir, 'mock-node.sh');
    fs.writeFileSync(
      mockNode,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'cat > "' + path.join(tmpDir, 'stdin.json') + '"',
        'test "${HF_HUB_OFFLINE:-}" = "1"',
        'test -z "${OPENAI_API_KEY:-}"',
        'printf \'%s\\n\' \'{"ok":true,"text":"add CSV export for filtered rows only","model":"local-mock"}\'',
      ].join('\n') + '\n',
      { mode: 0o700 },
    );
    const res = transcribeVoiceAudio({
      mode: 'local_onnx',
      allowLocalOnnx: true,
      audioPath: wavFile,
      expectedSha256: computeAudioSha256(wavBytes),
      nodeBin: mockNode,
      localFilesOnly: true,
      ffmpegTimeoutMs: 15_000,
      workerTimeoutMs: 10_000,
    });
    expect(res.ok).toBe(true);
    expect(res.externalApiSpendUsd).toBe(0);
    if (res.ok) {
      expect(res.adapter).toBe('local_onnx');
      expect(res.transcript).toBe('add CSV export for filtered rows only');
      expect(res.model).toBe('local-mock');
    }
    const sent = JSON.parse(fs.readFileSync(path.join(tmpDir, 'stdin.json'), 'utf8')) as { localFilesOnly: boolean; wavPath: string };
    expect(sent.localFilesOnly).toBe(true);
    expect(sent.wavPath.endsWith('input-16k.wav')).toBe(true);
  });
});
