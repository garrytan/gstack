import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { resolveStateRoot, type StateRootEnv } from '../state-root';
import { computeAudioSha256, verifyAudioIntegrity } from './intake';

export const DEFAULT_FFMPEG_TIMEOUT_MS = 30_000;
export const DEFAULT_ONNX_WORKER_TIMEOUT_MS = 120_000;
export const DEFAULT_LOCAL_WHISPER_MODEL = 'onnx-community/whisper-tiny.en';
export const TARGET_SAMPLE_RATE = 16_000;
export const TARGET_CHANNELS = 1;

export type SttErrorCode =
  | 'STT_AUDIO_MISSING'
  | 'STT_AUDIO_HASH_MISMATCH'
  | 'STT_FIXTURE_NOT_FOUND'
  | 'STT_FIXTURE_INVALID'
  | 'STT_FFMPEG_MISSING'
  | 'STT_FFMPEG_TIMEOUT'
  | 'STT_FFMPEG_FAILED'
  | 'STT_WAV_INVALID'
  | 'STT_LOCAL_OPT_IN_REQUIRED'
  | 'STT_LOCAL_NODE_MISSING'
  | 'STT_LOCAL_ONNX_TIMEOUT'
  | 'STT_LOCAL_ONNX_FAILED';

export interface RecordedTranscriptFixture {
  transcript: string;
  language?: string;
  durationSeconds?: number;
}

export interface RecordedSttRequest {
  mode: 'recorded';
  audioPath?: string;
  audioBytes?: Uint8Array | Buffer;
  expectedSha256: string;
  fixtures?: Record<string, string | RecordedTranscriptFixture>;
  fixtureManifestPath?: string;
  fixtureKey?: string;
}

export interface LocalOnnxSttRequest {
  mode: 'local_onnx';
  allowLocalOnnx: boolean;
  audioPath: string;
  expectedSha256?: string;
  model?: string;
  cacheDir?: string;
  localFilesOnly?: boolean;
  ffmpegBin?: string;
  ffmpegTimeoutMs?: number;
  nodeBin?: string;
  workerTimeoutMs?: number;
}

export type SttRequest = RecordedSttRequest | LocalOnnxSttRequest;

export type SttResult =
  | {
      ok: true;
      adapter: 'recorded' | 'local_onnx';
      transcript: string;
      audioSha256: string;
      externalApiSpendUsd: 0;
      model?: string;
      language?: string;
    }
  | {
      ok: false;
      adapter: 'recorded' | 'local_onnx';
      code: SttErrorCode;
      reason: string;
      externalApiSpendUsd: 0;
    };

export interface TranscodeOptions {
  outputPath?: string;
  outputFormat?: 'wav' | 's16le' | 'f32le';
  ffmpegBin?: string;
  timeoutMs?: number;
}

export type TranscodeResult =
  | {
      ok: true;
      outputPath: string;
      outputFormat: 'wav' | 's16le' | 'f32le';
      sampleRate: 16000;
      channels: 1;
      bytes: Buffer;
      pcmFloat32: Float32Array;
      durationSeconds: number;
    }
  | {
      ok: false;
      code: 'STT_AUDIO_MISSING' | 'STT_FFMPEG_MISSING' | 'STT_FFMPEG_TIMEOUT' | 'STT_FFMPEG_FAILED' | 'STT_WAV_INVALID';
      reason: string;
    };

export interface ParsedWavAudio {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  samples: Float32Array;
  durationSeconds: number;
}

const STRIPPED_CREDENTIAL_ENV_RE = /(?:_API_KEY|_API_TOKEN|_ACCESS_KEY|_SECRET(?:_KEY)?|^HF_TOKEN$|^HUGGING_FACE_HUB_TOKEN$)/i;

function safePositiveTimeout(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.min(Math.floor(value), 600_000);
  }
  return fallback;
}

export function defaultLocalModelCacheDir(env: StateRootEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return path.join(resolveStateRoot(env, platform), 'voice-preview', 'models');
}

export function createPcm16MonoWavBuffer(samples: Float32Array | Int16Array, sampleRate: number): Buffer {
  const count = samples.length;
  const dataBytes = count * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < count; i += 1) {
    let s16: number;
    if (samples instanceof Int16Array) {
      s16 = samples[i];
    } else {
      const clamped = Math.max(-1, Math.min(1, samples[i]));
      s16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    buf.writeInt16LE(s16, 44 + i * 2);
  }
  return buf;
}

export function parsePcm16MonoWavToFloat32(wav: Buffer): ParsedWavAudio | null {
  if (wav.byteLength < 44) return null;
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= wav.byteLength) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (bodyStart + size > wav.byteLength) return null;
    if (id === 'fmt ' && size >= 16) {
      audioFormat = wav.readUInt16LE(bodyStart);
      channels = wav.readUInt16LE(bodyStart + 2);
      sampleRate = wav.readUInt32LE(bodyStart + 4);
      bitsPerSample = wav.readUInt16LE(bodyStart + 14);
    } else if (id === 'data') {
      dataStart = bodyStart;
      dataSize = size;
    }
    offset = bodyStart + size + (size % 2);
  }

  if (audioFormat !== 1 || channels !== 1 || bitsPerSample !== 16 || sampleRate <= 0 || dataStart < 0) {
    return null;
  }
  const sampleCount = Math.floor(dataSize / 2);
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = wav.readInt16LE(dataStart + i * 2) / 32768;
  }
  return {
    sampleRate,
    channels,
    bitsPerSample,
    samples,
    durationSeconds: sampleCount / sampleRate,
  };
}

function rawPcmToFloat32(bytes: Buffer, format: 's16le' | 'f32le'): Float32Array {
  if (format === 'f32le') {
    const count = Math.floor(bytes.byteLength / 4);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i += 1) out[i] = bytes.readFloatLE(i * 4);
    return out;
  }
  const count = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = bytes.readInt16LE(i * 2) / 32768;
  return out;
}

export function transcodeTo16kMonoPcm(inputPath: string, opts: TranscodeOptions = {}): TranscodeResult {
  if (!inputPath || !fs.existsSync(inputPath)) {
    return { ok: false, code: 'STT_AUDIO_MISSING', reason: `Input audio file not found: ${inputPath}` };
  }
  const outputFormat = opts.outputFormat ?? 'wav';
  const ffmpegBin = opts.ffmpegBin ?? 'ffmpeg';
  const timeoutMs = safePositiveTimeout(opts.timeoutMs, DEFAULT_FFMPEG_TIMEOUT_MS);

  let ownedTempDir: string | null = null;
  let outputPath = opts.outputPath;
  if (!outputPath) {
    ownedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stt-'));
    const ext = outputFormat === 'wav' ? 'wav' : 'pcm';
    outputPath = path.join(ownedTempDir, `audio-16k.${ext}`);
  }

  const codec = outputFormat === 'f32le' ? 'pcm_f32le' : 'pcm_s16le';
  const args = [
    '-y',
    '-v', 'error',
    '-i', inputPath,
    '-ac', String(TARGET_CHANNELS),
    '-ar', String(TARGET_SAMPLE_RATE),
    '-c:a', codec,
    '-f', outputFormat,
    outputPath,
  ];

  try {
    const run = spawnSync(ffmpegBin, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    const errCode = (run.error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ENOENT') {
      return { ok: false, code: 'STT_FFMPEG_MISSING', reason: `ffmpeg binary not found (${ffmpegBin}). Install ffmpeg to transcode voice audio.` };
    }
    if (errCode === 'ETIMEDOUT') {
      return { ok: false, code: 'STT_FFMPEG_TIMEOUT', reason: `ffmpeg timed out after ${timeoutMs}ms.` };
    }
    if (run.status !== 0 || !fs.existsSync(outputPath)) {
      const detail = (run.stderr || run.error?.message || `exit ${run.status ?? 'null'}`).trim();
      return { ok: false, code: 'STT_FFMPEG_FAILED', reason: `ffmpeg transcode failed: ${detail}` };
    }
    const bytes = fs.readFileSync(outputPath);
    if (bytes.byteLength === 0) {
      return { ok: false, code: 'STT_FFMPEG_FAILED', reason: 'ffmpeg produced empty output.' };
    }
    let pcmFloat32: Float32Array;
    if (outputFormat === 'wav') {
      const parsed = parsePcm16MonoWavToFloat32(bytes);
      if (!parsed || parsed.sampleRate !== TARGET_SAMPLE_RATE || parsed.channels !== TARGET_CHANNELS) {
        return { ok: false, code: 'STT_WAV_INVALID', reason: 'Transcoded WAV header is not 16kHz mono PCM16.' };
      }
      pcmFloat32 = parsed.samples;
    } else {
      pcmFloat32 = rawPcmToFloat32(bytes, outputFormat);
    }
    return {
      ok: true,
      outputPath,
      outputFormat,
      sampleRate: TARGET_SAMPLE_RATE,
      channels: TARGET_CHANNELS,
      bytes,
      pcmFloat32,
      durationSeconds: pcmFloat32.length / TARGET_SAMPLE_RATE,
    };
  } finally {
    if (ownedTempDir) {
      fs.rmSync(ownedTempDir, { recursive: true, force: true });
    }
  }
}

function loadRecordedFixtures(
  req: RecordedSttRequest,
): { ok: true; map: Record<string, string | RecordedTranscriptFixture> } | { ok: false; code: 'STT_FIXTURE_INVALID'; reason: string } {
  const merged: Record<string, string | RecordedTranscriptFixture> = {};
  if (req.fixtureManifestPath) {
    if (!fs.existsSync(req.fixtureManifestPath)) {
      return { ok: false, code: 'STT_FIXTURE_INVALID', reason: `Fixture manifest not found: ${req.fixtureManifestPath}` };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(req.fixtureManifestPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, code: 'STT_FIXTURE_INVALID', reason: 'Fixture manifest must be a JSON object.' };
      }
      Object.assign(merged, parsed as Record<string, string | RecordedTranscriptFixture>);
    } catch (err) {
      return { ok: false, code: 'STT_FIXTURE_INVALID', reason: `Failed to parse fixture manifest: ${(err as Error).message}` };
    }
  }
  if (req.fixtures) Object.assign(merged, req.fixtures);
  return { ok: true, map: merged };
}

export function transcribeRecorded(req: RecordedSttRequest): SttResult {
  if (!req.audioBytes && (!req.audioPath || !fs.existsSync(req.audioPath))) {
    return {
      ok: false,
      adapter: 'recorded',
      code: 'STT_AUDIO_MISSING',
      reason: `Audio payload not found${req.audioPath ? `: ${req.audioPath}` : ''}.`,
      externalApiSpendUsd: 0,
    };
  }
  const integrity = verifyAudioIntegrity(req.expectedSha256, req.audioBytes, req.audioPath);
  if (!integrity.ok) {
    return {
      ok: false,
      adapter: 'recorded',
      code: 'STT_AUDIO_HASH_MISMATCH',
      reason: integrity.reason,
      externalApiSpendUsd: 0,
    };
  }
  const loaded = loadRecordedFixtures(req);
  if (!loaded.ok) {
    return { ok: false, adapter: 'recorded', code: loaded.code, reason: loaded.reason, externalApiSpendUsd: 0 };
  }
  const entry =
    loaded.map[integrity.actualSha256] ??
    (req.fixtureKey ? loaded.map[req.fixtureKey] : undefined);
  if (entry === undefined) {
    return {
      ok: false,
      adapter: 'recorded',
      code: 'STT_FIXTURE_NOT_FOUND',
      reason: `No recorded transcript fixture found for sha256 ${integrity.actualSha256}.`,
      externalApiSpendUsd: 0,
    };
  }
  const transcript = typeof entry === 'string' ? entry : entry.transcript;
  const language = typeof entry === 'string' ? undefined : entry.language;
  if (typeof transcript !== 'string') {
    return {
      ok: false,
      adapter: 'recorded',
      code: 'STT_FIXTURE_INVALID',
      reason: 'Recorded transcript fixture entry must contain a string transcript.',
      externalApiSpendUsd: 0,
    };
  }
  return {
    ok: true,
    adapter: 'recorded',
    transcript,
    audioSha256: integrity.actualSha256,
    externalApiSpendUsd: 0,
    language,
  };
}

export function buildLocalOnnxWorkerEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  localFilesOnly = true,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) { if (STRIPPED_CREDENTIAL_ENV_RE.test(key)) delete env[key]; }
  if (localFilesOnly) {
    env.HF_HUB_OFFLINE = '1';
    env.TRANSFORMERS_OFFLINE = '1';
  }
  return env;
}

export function buildLocalOnnxWorkerScript(): string {
  return [
    "import * as fs from 'node:fs';",
    "const raw = fs.readFileSync(0, 'utf8');",
    "const cfg = JSON.parse(raw);",
    "const wav = fs.readFileSync(cfg.wavPath);",
    "let off = 12, dataStart = -1, dataSize = 0;",
    "while (off + 8 <= wav.byteLength) {",
    "  const id = wav.toString('ascii', off, off + 4);",
    "  const sz = wav.readUInt32LE(off + 4);",
    "  if (id === 'data') { dataStart = off + 8; dataSize = sz; break; }",
    "  off += 8 + sz + (sz % 2);",
    "}",
    "if (dataStart < 0) throw new Error('WAV missing data chunk');",
    "const count = Math.floor(dataSize / 2);",
    "const pcm = new Float32Array(count);",
    "for (let i = 0; i < count; i++) pcm[i] = wav.readInt16LE(dataStart + i * 2) / 32768;",
    "const { pipeline, env } = await import('@huggingface/transformers');",
    "env.allowLocalModels = true;",
    "env.allowRemoteModels = !cfg.localFilesOnly;",
    "if (cfg.cacheDir) env.cacheDir = cfg.cacheDir;",
    "const asr = await pipeline('automatic-speech-recognition', cfg.model, { local_files_only: Boolean(cfg.localFilesOnly) });",
    "const out = await asr(pcm);",
    "const text = Array.isArray(out) ? out.map((x) => x.text || '').join(' ').trim() : String(out?.text || '').trim();",
    "process.stdout.write(JSON.stringify({ ok: true, text, model: cfg.model }) + '\\n');",
  ].join('\n');
}

export function transcribeLocalOnnx(req: LocalOnnxSttRequest): SttResult {
  if (req.allowLocalOnnx !== true) {
    return {
      ok: false,
      adapter: 'local_onnx',
      code: 'STT_LOCAL_OPT_IN_REQUIRED',
      reason: 'Local ONNX Whisper worker requires explicit allowLocalOnnx: true opt-in.',
      externalApiSpendUsd: 0,
    };
  }
  if (!req.audioPath || !fs.existsSync(req.audioPath)) {
    return {
      ok: false,
      adapter: 'local_onnx',
      code: 'STT_AUDIO_MISSING',
      reason: `Input audio file not found: ${req.audioPath}`,
      externalApiSpendUsd: 0,
    };
  }
  const audioBytes = fs.readFileSync(req.audioPath);
  const actualSha256 = computeAudioSha256(audioBytes);
  if (req.expectedSha256) {
    const check = verifyAudioIntegrity(req.expectedSha256, audioBytes);
    if (!check.ok) {
      return { ok: false, adapter: 'local_onnx', code: 'STT_AUDIO_HASH_MISMATCH', reason: check.reason, externalApiSpendUsd: 0 };
    }
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-onnx-stt-'));
  try {
    const wavPath = path.join(workDir, 'input-16k.wav');
    const transcoded = transcodeTo16kMonoPcm(req.audioPath, {
      outputPath: wavPath,
      outputFormat: 'wav',
      ffmpegBin: req.ffmpegBin,
      timeoutMs: req.ffmpegTimeoutMs,
    });
    if (!transcoded.ok) {
      return { ok: false, adapter: 'local_onnx', code: transcoded.code, reason: transcoded.reason, externalApiSpendUsd: 0 };
    }

    const localFilesOnly = req.localFilesOnly !== false;
    const model = req.model ?? DEFAULT_LOCAL_WHISPER_MODEL;
    const cacheDir = req.cacheDir ?? defaultLocalModelCacheDir();
    const nodeBin = req.nodeBin ?? 'node';
    const timeoutMs = safePositiveTimeout(req.workerTimeoutMs, DEFAULT_ONNX_WORKER_TIMEOUT_MS);
    const payload = JSON.stringify({ wavPath, model, cacheDir, localFilesOnly });

    const run = spawnSync(nodeBin, ['--input-type=module', '-e', buildLocalOnnxWorkerScript()], {
      input: payload,
      encoding: 'utf8',
      env: buildLocalOnnxWorkerEnv(process.env, localFilesOnly),
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    const errCode = (run.error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ENOENT') {
      return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_NODE_MISSING', reason: `Node runtime not found (${nodeBin}).`, externalApiSpendUsd: 0 };
    }
    if (errCode === 'ETIMEDOUT') {
      return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_ONNX_TIMEOUT', reason: `Local ONNX worker timed out after ${timeoutMs}ms.`, externalApiSpendUsd: 0 };
    }
    if (run.status !== 0) {
      const detail = (run.stderr || run.error?.message || `exit ${run.status ?? 'null'}`).trim();
      return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_ONNX_FAILED', reason: `Local ONNX worker failed: ${detail}`, externalApiSpendUsd: 0 };
    }
    const stdoutLine = (run.stdout || '').trim().split('\n').pop() ?? '';
    let parsed: { ok?: boolean; text?: string; model?: string; error?: string };
    try {
      parsed = JSON.parse(stdoutLine);
    } catch {
      return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_ONNX_FAILED', reason: 'Local ONNX worker returned invalid JSON output.', externalApiSpendUsd: 0 };
    }
    if (!parsed.ok || typeof parsed.text !== 'string') {
      return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_ONNX_FAILED', reason: parsed.error || 'Local ONNX worker returned no transcript.', externalApiSpendUsd: 0 };
    }
    return {
      ok: true,
      adapter: 'local_onnx',
      transcript: parsed.text,
      audioSha256: actualSha256,
      externalApiSpendUsd: 0,
      model: parsed.model ?? model,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function transcribeVoiceAudio(req: SttRequest): SttResult {
  if (req.mode === 'recorded') return transcribeRecorded(req);
  return transcribeLocalOnnx(req);
}
