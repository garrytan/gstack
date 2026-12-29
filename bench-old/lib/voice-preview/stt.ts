import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from '../spawn-sync';
import { resolveStateRoot, type StateRootEnv } from '../state-root';
import { computeAudioSha256, MAX_AUDIO_FILE_BYTES, MAX_VOICE_DURATION_SECONDS, verifyAudioIntegrity } from './intake';

export const DEFAULT_FFMPEG_TIMEOUT_MS = 30_000;
export const DEFAULT_ONNX_WORKER_TIMEOUT_MS = 120_000;
export const DEFAULT_LOCAL_WHISPER_MODEL = 'onnx-community/whisper-tiny.en';
export const TARGET_SAMPLE_RATE = 16_000;
export const TARGET_CHANNELS = 1;
export const MAX_DECODED_PCM_BYTES = MAX_VOICE_DURATION_SECONDS * TARGET_SAMPLE_RATE * 2 + 4096;

export type SttErrorCode =
  | 'STT_AUDIO_MISSING'
  | 'STT_AUDIO_TOO_LARGE'
  | 'STT_AUDIO_HASH_MISMATCH'
  | 'STT_CONTAINER_UNSUPPORTED'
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
      outputPath: string | null;
      outputFormat: 'wav' | 's16le' | 'f32le';
      sampleRate: 16000;
      channels: 1;
      bytes: Buffer;
      pcmFloat32: Float32Array;
      durationSeconds: number;
    }
  | {
      ok: false;
      code: 'STT_AUDIO_MISSING' | 'STT_AUDIO_TOO_LARGE' | 'STT_CONTAINER_UNSUPPORTED' | 'STT_FFMPEG_MISSING' | 'STT_FFMPEG_TIMEOUT' | 'STT_FFMPEG_FAILED' | 'STT_WAV_INVALID';
      reason: string;
    };

export interface ParsedWavAudio {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  samples: Float32Array;
  durationSeconds: number;
}

const ALLOWED_SUBPROCESS_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT',
]);

function safePositiveTimeout(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.max(1, Math.min(Math.floor(value), 600_000));
  }
  return fallback;
}

export function defaultLocalModelCacheDir(env: StateRootEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return path.join(resolveStateRoot(env, platform), 'voice-preview', 'models');
}

export function buildSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(baseEnv)) {
    const lookup = platform === 'win32' ? key.toUpperCase() : key;
    if (ALLOWED_SUBPROCESS_ENV_KEYS.has(lookup) && baseEnv[key] !== undefined) {
      env[key] = baseEnv[key];
    }
  }
  return env;
}

export function buildLocalOnnxWorkerEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  localFilesOnly = true,
): NodeJS.ProcessEnv {
  const env = buildSubprocessEnv(baseEnv);
  if (localFilesOnly) {
    env.HF_HUB_OFFLINE = '1';
    env.TRANSFORMERS_OFFLINE = '1';
  }
  return env;
}

export const TRANSFORMERS_VERSION = '4.3.2';

/** Speech recognition takes hundreds of MB, so gstack leaves it out: people who want it install it here, outside the checkout. */
export function defaultLocalRuntimeDir(env: StateRootEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return path.join(resolveStateRoot(env, platform), 'voice-preview', 'runtime');
}

const GSTACK_ROOT = path.resolve(import.meta.dir, '..', '..');

/** An install from before the package was left out still has it in gstack's own node_modules. Checked on disk first: Bun answers a miss from its download cache. */
export function resolveTransformersModuleUrl(runtimeDir = defaultLocalRuntimeDir(), gstackRoot = GSTACK_ROOT): string {
  for (const dir of [runtimeDir, gstackRoot]) {
    const pkg = path.join(dir, 'node_modules', '@huggingface', 'transformers', 'package.json');
    if (fs.existsSync(pkg)) return pathToFileURL(createRequire(path.join(dir, 'package.json')).resolve('@huggingface/transformers')).href;
  }
  throw new Error(`Local speech recognition needs a package gstack does not install (about 700 MB). Install it once with: npm install --prefix "${runtimeDir}" @huggingface/transformers@${TRANSFORMERS_VERSION}`);
}

export function detectAudioContainerFormat(bytes: Uint8Array | Buffer): string | null {
  if (bytes.byteLength < 12) return null;
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const head4 = buf.toString('ascii', 0, 4);
  if (head4 === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (head4 === 'OggS') return 'ogg';
  if (head4 === 'caff') return 'caf';
  if (head4 === 'fLaC') return 'flac';
  if (buf.toString('ascii', 4, 8) === 'ftyp') return 'mov';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'matroska';
  if (buf.toString('ascii', 0, 5) === '#!AMR') return 'amr';
  if (buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return 'aac';
  return null;
}

function readBoundedAudioFile(
  filePath: string,
): { ok: true; bytes: Buffer } | { ok: false; code: 'STT_AUDIO_MISSING' | 'STT_AUDIO_TOO_LARGE'; reason: string } {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, code: 'STT_AUDIO_MISSING', reason: 'Input audio path is empty.' };
  }
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) {
      return { ok: false, code: 'STT_AUDIO_MISSING', reason: `Input audio path is not a regular file: ${filePath}` };
    }
    if (stat.size <= 0) {
      return { ok: false, code: 'STT_AUDIO_MISSING', reason: `Input audio file is empty: ${filePath}` };
    }
    if (stat.size > MAX_AUDIO_FILE_BYTES) {
      return { ok: false, code: 'STT_AUDIO_TOO_LARGE', reason: `Input audio exceeds ${MAX_AUDIO_FILE_BYTES} bytes.` };
    }
    return { ok: true, bytes: fs.readFileSync(filePath) };
  } catch {
    return { ok: false, code: 'STT_AUDIO_MISSING', reason: `Input audio file not found or unreadable: ${filePath}` };
  }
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

  if (audioFormat !== 1 || channels !== 1 || bitsPerSample !== 16 || sampleRate <= 0 || dataStart < 0) return null;
  const sampleCount = Math.floor(dataSize / 2);
  if (sampleCount === 0) return null;
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = wav.readInt16LE(dataStart + i * 2) / 32768;
  }
  return { sampleRate, channels, bitsPerSample, samples, durationSeconds: sampleCount / sampleRate };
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

function transcodeVerifiedBytes(bytes: Buffer, opts: TranscodeOptions = {}): TranscodeResult {
  const containerFormat = detectAudioContainerFormat(bytes);
  if (!containerFormat) {
    return { ok: false, code: 'STT_CONTAINER_UNSUPPORTED', reason: 'Unsupported or disguised audio container magic bytes.' };
  }
  const outputFormat = opts.outputFormat ?? 'wav';
  const ffmpegBin = opts.ffmpegBin ?? 'ffmpeg';
  const timeoutMs = safePositiveTimeout(opts.timeoutMs, DEFAULT_FFMPEG_TIMEOUT_MS);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stt-'));
  try {
    const stagedInput = path.join(workDir, 'staged-input.bin');
    fs.writeFileSync(stagedInput, bytes, { mode: 0o600 });
    const ext = outputFormat === 'wav' ? 'wav' : 'pcm';
    const targetOut = opts.outputPath ? path.resolve(opts.outputPath) : path.join(workDir, `audio-16k.${ext}`);
    const codec = outputFormat === 'f32le' ? 'pcm_f32le' : 'pcm_s16le';
    const maxBytes = outputFormat === 'f32le' ? MAX_DECODED_PCM_BYTES * 2 : MAX_DECODED_PCM_BYTES;
    const args = [
      '-nostdin', '-y', '-v', 'error',
      '-protocol_whitelist', 'file',
      '-f', containerFormat,
      '-i', `file:${stagedInput}`,
      '-vn', '-sn', '-dn',
      '-t', String(MAX_VOICE_DURATION_SECONDS),
      '-fs', String(maxBytes),
      '-ac', String(TARGET_CHANNELS),
      '-ar', String(TARGET_SAMPLE_RATE),
      '-c:a', codec,
      '-f', outputFormat,
      targetOut,
    ];
    const run = spawnSync(ffmpegBin, args, {
      cwd: workDir,
      env: buildSubprocessEnv(process.env),
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    const errCode = (run.error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ENOENT') {
      return { ok: false, code: 'STT_FFMPEG_MISSING', reason: `ffmpeg binary not found (${ffmpegBin}). Install ffmpeg to transcode voice audio.` };
    }
    if (errCode === 'ETIMEDOUT') {
      return { ok: false, code: 'STT_FFMPEG_TIMEOUT', reason: `ffmpeg timed out after ${timeoutMs}ms.` };
    }
    if (run.status !== 0 || !fs.existsSync(targetOut)) {
      const detail = (run.stderr || run.error?.message || `exit ${run.status ?? 'null'}`).trim();
      return { ok: false, code: 'STT_FFMPEG_FAILED', reason: `ffmpeg transcode failed: ${detail}` };
    }
    const outStat = fs.lstatSync(targetOut);
    if (!outStat.isFile() || outStat.size === 0 || outStat.size > maxBytes + 65536) {
      return { ok: false, code: 'STT_WAV_INVALID', reason: 'ffmpeg produced empty or oversized output.' };
    }
    const outBytes = fs.readFileSync(targetOut);
    let pcmFloat32: Float32Array;
    if (outputFormat === 'wav') {
      const parsed = parsePcm16MonoWavToFloat32(outBytes);
      if (!parsed || parsed.sampleRate !== TARGET_SAMPLE_RATE || parsed.channels !== TARGET_CHANNELS) {
        return { ok: false, code: 'STT_WAV_INVALID', reason: 'Transcoded WAV header is not non-empty 16kHz mono PCM16.' };
      }
      pcmFloat32 = parsed.samples;
    } else {
      pcmFloat32 = rawPcmToFloat32(outBytes, outputFormat);
      if (pcmFloat32.length === 0) {
        return { ok: false, code: 'STT_WAV_INVALID', reason: 'Transcoded PCM contains zero samples.' };
      }
    }
    return {
      ok: true,
      outputPath: opts.outputPath ? targetOut : null,
      outputFormat,
      sampleRate: TARGET_SAMPLE_RATE,
      channels: TARGET_CHANNELS,
      bytes: outBytes,
      pcmFloat32,
      durationSeconds: pcmFloat32.length / TARGET_SAMPLE_RATE,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function transcodeTo16kMonoPcm(inputPath: string, opts: TranscodeOptions = {}): TranscodeResult {
  const read = readBoundedAudioFile(inputPath);
  if (!read.ok) return read;
  return transcodeVerifiedBytes(read.bytes, opts);
}

function loadRecordedFixtures(
  req: RecordedSttRequest,
): { ok: true; map: Record<string, unknown> } | { ok: false; code: 'STT_FIXTURE_INVALID'; reason: string } {
  const merged: Record<string, unknown> = Object.create(null);
  if (req.fixtureManifestPath) {
    if (!fs.existsSync(req.fixtureManifestPath)) {
      return { ok: false, code: 'STT_FIXTURE_INVALID', reason: `Fixture manifest not found: ${req.fixtureManifestPath}` };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(req.fixtureManifestPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, code: 'STT_FIXTURE_INVALID', reason: 'Fixture manifest must be a JSON object.' };
      }
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) merged[k] = v;
    } catch (err) {
      return { ok: false, code: 'STT_FIXTURE_INVALID', reason: `Failed to parse fixture manifest: ${(err as Error).message}` };
    }
  }
  if (req.fixtures) {
    for (const [k, v] of Object.entries(req.fixtures)) merged[k] = v;
  }
  return { ok: true, map: merged };
}

export function transcribeRecorded(req: RecordedSttRequest): SttResult {
  let audioBytes: Uint8Array | Buffer;
  if (req.audioBytes) {
    audioBytes = req.audioBytes;
  } else if (req.audioPath) {
    const read = readBoundedAudioFile(req.audioPath);
    if (!read.ok) return { ok: false, adapter: 'recorded', code: read.code, reason: read.reason, externalApiSpendUsd: 0 };
    audioBytes = read.bytes;
  } else {
    return { ok: false, adapter: 'recorded', code: 'STT_AUDIO_MISSING', reason: 'Audio payload not provided.', externalApiSpendUsd: 0 };
  }
  const integrity = verifyAudioIntegrity(req.expectedSha256, audioBytes);
  if (!integrity.ok) {
    return { ok: false, adapter: 'recorded', code: 'STT_AUDIO_HASH_MISMATCH', reason: integrity.reason, externalApiSpendUsd: 0 };
  }
  const loaded = loadRecordedFixtures(req);
  if (!loaded.ok) {
    return { ok: false, adapter: 'recorded', code: loaded.code, reason: loaded.reason, externalApiSpendUsd: 0 };
  }
  const hasHash = Object.hasOwn(loaded.map, integrity.actualSha256);
  const hasKey = typeof req.fixtureKey === 'string' && Object.hasOwn(loaded.map, req.fixtureKey);
  const entry = hasHash ? loaded.map[integrity.actualSha256] : (hasKey ? loaded.map[req.fixtureKey as string] : undefined);
  if (entry === undefined) {
    return { ok: false, adapter: 'recorded', code: 'STT_FIXTURE_NOT_FOUND', reason: `No recorded transcript fixture found for sha256 ${integrity.actualSha256}.`, externalApiSpendUsd: 0 };
  }
  if (entry === null || (typeof entry !== 'string' && (typeof entry !== 'object' || Array.isArray(entry)))) {
    return { ok: false, adapter: 'recorded', code: 'STT_FIXTURE_INVALID', reason: 'Recorded transcript fixture entry must be a string or object.', externalApiSpendUsd: 0 };
  }
  const transcript = typeof entry === 'string' ? entry : (entry as RecordedTranscriptFixture).transcript;
  const language = typeof entry === 'string' ? undefined : (entry as RecordedTranscriptFixture).language;
  if (typeof transcript !== 'string') {
    return { ok: false, adapter: 'recorded', code: 'STT_FIXTURE_INVALID', reason: 'Recorded transcript fixture entry must contain a string transcript.', externalApiSpendUsd: 0 };
  }
  return { ok: true, adapter: 'recorded', transcript, audioSha256: integrity.actualSha256, externalApiSpendUsd: 0, language };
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
    "const { pipeline, env } = await import(cfg.transformersModuleUrl);",
    "env.allowLocalModels = true;",
    "env.allowRemoteModels = !cfg.localFilesOnly;",
    "if (cfg.cacheDir) env.cacheDir = cfg.cacheDir;",
    "const asr = await pipeline('automatic-speech-recognition', cfg.model, { local_files_only: Boolean(cfg.localFilesOnly) });",
    "const out = await asr(pcm, { chunk_length_s: 30, stride_length_s: 5 });",
    "const text = Array.isArray(out) ? out.map((x) => x.text || '').join(' ').trim() : String(out?.text || '').trim();",
    "process.stdout.write(JSON.stringify({ ok: true, text, model: cfg.model }) + '\\n');",
  ].join('\n');
}

export function transcribeLocalOnnx(req: LocalOnnxSttRequest): SttResult {
  if (req.allowLocalOnnx !== true) {
    return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_OPT_IN_REQUIRED', reason: 'Local ONNX Whisper worker requires explicit allowLocalOnnx: true opt-in.', externalApiSpendUsd: 0 };
  }
  const read = readBoundedAudioFile(req.audioPath);
  if (!read.ok) {
    return { ok: false, adapter: 'local_onnx', code: read.code, reason: read.reason, externalApiSpendUsd: 0 };
  }
  const audioBytes = read.bytes;
  const actualSha256 = computeAudioSha256(audioBytes);
  if (req.expectedSha256 !== undefined) {
    const check = verifyAudioIntegrity(req.expectedSha256, audioBytes);
    if (!check.ok) {
      return { ok: false, adapter: 'local_onnx', code: 'STT_AUDIO_HASH_MISMATCH', reason: check.reason, externalApiSpendUsd: 0 };
    }
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-onnx-stt-'));
  try {
    const wavPath = path.join(workDir, 'input-16k.wav');
    const transcoded = transcodeVerifiedBytes(audioBytes, {
      outputPath: wavPath,
      outputFormat: 'wav',
      ffmpegBin: req.ffmpegBin,
      timeoutMs: req.ffmpegTimeoutMs,
    });
    if (!transcoded.ok) {
      return { ok: false, adapter: 'local_onnx', code: transcoded.code, reason: transcoded.reason, externalApiSpendUsd: 0 };
    }

    let transformersModuleUrl: string;
    try {
      transformersModuleUrl = resolveTransformersModuleUrl();
    } catch (err) {
      return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_ONNX_FAILED', reason: (err as Error).message, externalApiSpendUsd: 0 };
    }

    const localFilesOnly = req.localFilesOnly !== false;
    const model = req.model ?? DEFAULT_LOCAL_WHISPER_MODEL;
    const cacheDir = req.cacheDir ?? defaultLocalModelCacheDir();
    const nodeBin = req.nodeBin ?? 'node';
    const timeoutMs = safePositiveTimeout(req.workerTimeoutMs, DEFAULT_ONNX_WORKER_TIMEOUT_MS);
    const payload = JSON.stringify({ wavPath, model, cacheDir, localFilesOnly, transformersModuleUrl });

    const run = spawnSync(nodeBin, ['--input-type=module', '-e', buildLocalOnnxWorkerScript()], {
      cwd: workDir,
      input: payload,
      encoding: 'utf8',
      env: buildLocalOnnxWorkerEnv(process.env, localFilesOnly),
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdoutLine);
    } catch {
      return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_ONNX_FAILED', reason: 'Local ONNX worker returned invalid JSON output.', externalApiSpendUsd: 0 };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_ONNX_FAILED', reason: 'Local ONNX worker returned non-object JSON output.', externalApiSpendUsd: 0 };
    }
    const obj = parsed as { ok?: boolean; text?: string; model?: string; error?: string };
    if (!obj.ok || typeof obj.text !== 'string') {
      return { ok: false, adapter: 'local_onnx', code: 'STT_LOCAL_ONNX_FAILED', reason: obj.error || 'Local ONNX worker returned no transcript.', externalApiSpendUsd: 0 };
    }
    return { ok: true, adapter: 'local_onnx', transcript: obj.text, audioSha256: actualSha256, externalApiSpendUsd: 0, model: obj.model ?? model };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function transcribeVoiceAudio(req: SttRequest): SttResult {
  if (req.mode === 'recorded') return transcribeRecorded(req);
  return transcribeLocalOnnx(req);
}
