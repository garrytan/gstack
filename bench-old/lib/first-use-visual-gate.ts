/**
 * first-use-visual-gate — Pre-handoff visual & taste gate for UI platforms
 * (ios, android, web, macos; docs/first-use-check.md).
 *
 * Enforces four fail-closed requirements before a first build or major UI/UX
 * milestone reaches the owner:
 *   1. Real target-form-factor image screenshots verified structurally with
 *      dimensions (>= 64x64) and SHA-256 hashes inside a non-symlink directory.
 *   2. Structured benchmark against real top-grossing reference apps (Appllama MCP
 *      or documented live references), preserving reference URLs/IDs intact.
 *   3. Independent cross-modal visual evaluation by >= 2 distinct recognized
 *      non-builder model families (recommended: google/gemini-4-carbon +
 *      openai/gpt-6.3-astra for Anthropic UI), bound to build_fingerprint and
 *      every screenshot's SHA-256, failing closed if any judge shares the UI
 *      builder's provider family.
 *   4. Zero unresolved P0/P1 visual, layout, truncation, or taste defects
 *      (carrying open P0/P1 IDs across receipts of the same build until resolved).
 *
 * Server builds are exempt unless opted in via play.visual_gate: true or a
 * recorded visual-gate receipt.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EVIDENCE_MAX_BYTES,
  NOTE_MAX,
  modelFamily,
  plainLine,
  readManifest,
  type BuildId,
  type FirstUseCode,
  type FirstUseError,
  type Manifest,
} from './first-use';
import {
  MIN_SCREENSHOT_DIMENSION,
  VISUAL_IMAGE_EXTS,
  detectImageFormat,
  inspectImage,
  type ImageInfo,
  type VisualImageFormat,
} from './first-use-image';
import { newestModel } from './model-families';

export { MIN_SCREENSHOT_DIMENSION, VISUAL_IMAGE_EXTS, detectImageFormat, inspectImage, type ImageInfo, type VisualImageFormat };
export { parseVisualGateCli, type ParsedVisualGateCli } from './first-use-visual-gate-cli';

export const UI_PLATFORMS = ['ios', 'android', 'web', 'macos'] as const;
export type UiPlatform = typeof UI_PLATFORMS[number];
export const isUiPlatform = (platform: string | undefined): platform is UiPlatform =>
  (UI_PLATFORMS as readonly string[]).includes(platform ?? '');

export const KNOWN_VISUAL_JUDGE_FAMILIES = new Set(['anthropic', 'openai', 'google', 'xai', 'meta', 'deepseek', 'moonshotai', 'qwen']);

export const BENCHMARK_SOURCES = ['appllama', 'live-reference'] as const;
export type BenchmarkSource = typeof BENCHMARK_SOURCES[number];
export const VISUAL_JUDGE_VERDICTS = ['pass', 'fail'] as const;
export type VisualJudgeVerdict = typeof VISUAL_JUDGE_VERDICTS[number];
export const VISUAL_DEFECT_SEVERITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export type VisualDefectSeverity = typeof VISUAL_DEFECT_SEVERITIES[number];
export const VISUAL_DEFECT_CATEGORIES = ['visual', 'layout', 'truncation', 'taste'] as const;
export type VisualDefectCategory = typeof VISUAL_DEFECT_CATEGORIES[number];
export const VISUAL_DEFECT_STATUSES = ['open', 'resolved'] as const;
export type VisualDefectStatus = typeof VISUAL_DEFECT_STATUSES[number];

export interface VisualScreenshotInput { path: string; form_factor: string; screen?: string }
export interface VisualScreenshotEvidence { screen: string; form_factor: string; file: string; sha256: string; bytes: number; format: VisualImageFormat; width: number; height: number }
export interface VisualBenchmark { source: BenchmarkSource; app: string; reference: string; notes: string }
export interface VisualJudgeInput { model: string; verdict: VisualJudgeVerdict; summary: string; screenshot_sha256s: string[] }
export interface VisualJudge extends VisualJudgeInput { family: string }
export interface VisualDefect { id: string; severity: VisualDefectSeverity; category: VisualDefectCategory; status: VisualDefectStatus; summary: string; screen?: string; resolution?: string }
export interface VisualGateInput { build_fingerprint: string; screenshots: VisualScreenshotInput[]; benchmarks: VisualBenchmark[]; judges: VisualJudgeInput[]; findings?: VisualDefect[] }
export interface VisualGateReceipt {
  schema_version: 1; kind: 'first-use-visual-gate'; at: string; build_fingerprint: string; platform: BuildId['platform'];
  ui_builder: { model: string; family: string }; verdict: 'pass' | 'open';
  screenshots: VisualScreenshotEvidence[]; benchmarks: VisualBenchmark[]; judges: VisualJudge[]; findings: VisualDefect[]; open_p0: number; open_p1: number;
}
export interface VisualGateCheckResult { reasons: string[]; receipt?: VisualGateReceipt }

type Result<T> = T | { error: FirstUseError };
const fail = (code: FirstUseCode, detail: string) => ({ error: { code, detail } });
const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '');

export const REFERENCE_MAX = 2048;
const PLACEHOLDER_RE = /^(?:none|n\/a|na|tbd|todo|null|unknown|-+|--+|placeholder)$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/;
const ROUTER_PREFIXES = new Set(['openrouter', 'bedrock', 'vertex', 'together', 'fireworks']);

function cleanValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = plainLine(raw);
  return cleaned && !PLACEHOLDER_RE.test(cleaned) ? cleaned : '';
}

/** Sanitizes a benchmark reference/URL without stripping Markdown link destinations or silently truncating. */
function cleanReference(raw: unknown): { value: string } | { tooLong: number } {
  if (typeof raw !== 'string') return { value: '' };
  const stripped = raw
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const mdLink = /^!?\[[^\]]*\]\((https?:\/\/[^)\s]+)\)$/.exec(stripped);
  const value = mdLink ? mdLink[1]! : stripped;
  if (value.length > REFERENCE_MAX) return { tooLong: value.length };
  return { value: value && !PLACEHOLDER_RE.test(value) ? value : '' };
}

/** Recognizes only known model families (supporting routed prefixes like openrouter/google/...). */
export function knownVisualJudgeFamily(model: string): string | undefined {
  const trimmed = model.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f-\x9f]/.test(trimmed)) return undefined;
  const parts = trimmed.split('/');
  if (parts.some(p => !p || !MODEL_NAME_RE.test(p))) return undefined;
  const unwrapped = parts.length >= 2 && ROUTER_PREFIXES.has(parts[0]!.toLowerCase())
    ? parts.slice(1).join('/')
    : trimmed;
  if (!unwrapped || unwrapped.split('/').length > 2) return undefined;
  const family = modelFamily(unwrapped);
  return family && KNOWN_VISUAL_JUDGE_FAMILIES.has(family) ? family : undefined;
}

export function uiBuilderOf(manifest: Pick<Manifest, 'builder' | 'ui_builder'>): { model: string; family: string } {
  return manifest.ui_builder ?? manifest.builder;
}

export function recommendedVisualJudges(uiBuilderFamily: string): [string, string] {
  const astra = `openai/${newestModel('astra')}`;
  if (uiBuilderFamily === 'google') return [`anthropic/${newestModel('opus')}`, astra];
  if (uiBuilderFamily === 'openai') return [`google/${newestModel('carbon')}`, `anthropic/${newestModel('opus')}`];
  return [`google/${newestModel('carbon')}`, astra];
}

function ensureContainedDir(runDir: string, subdir: string): Result<{ realSubdir: string }> {
  let realRun: string;
  try { realRun = fs.realpathSync(runDir); } catch (e) {
    return fail('FIRST_USE_RECORD_INVALID', `cannot resolve run directory ${runDir}: ${(e as Error).message}`);
  }
  const target = path.join(realRun, subdir);
  let existed = false;
  try {
    const st = fs.lstatSync(target);
    existed = true;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return fail('FIRST_USE_RECORD_INVALID', `${subdir} inside ${runDir} must be a real directory, not a symlink or file`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      return fail('FIRST_USE_RECORD_INVALID', `cannot inspect ${target}: ${(e as Error).message}`);
    }
  }
  if (!existed) {
    try { fs.mkdirSync(target, { recursive: false }); } catch (e) {
      return fail('FIRST_USE_RECORD_INVALID', `cannot create ${target}: ${(e as Error).message}`);
    }
  }
  let realTarget: string;
  try { realTarget = fs.realpathSync(target); } catch (e) {
    return fail('FIRST_USE_RECORD_INVALID', `cannot resolve ${target}: ${(e as Error).message}`);
  }
  if (realTarget !== path.join(realRun, subdir) || !realTarget.startsWith(realRun + path.sep)) {
    return fail('FIRST_USE_RECORD_INVALID', `${subdir} resolves outside run directory ${realRun}`);
  }
  return { realSubdir: realTarget };
}

function readRegularFileNoFollow(src: string): Result<{ bytes: Buffer }> {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try { fd = fs.openSync(src, flags); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return fail('FIRST_USE_RECORD_INVALID', `no screenshot file at ${src}`);
    if (code === 'ELOOP') return fail('FIRST_USE_RECORD_INVALID', `screenshot ${src} must be a regular file, not a link or directory`);
    return fail('FIRST_USE_RECORD_INVALID', `cannot open screenshot ${src}: ${(e as Error).message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return fail('FIRST_USE_RECORD_INVALID', `screenshot ${src} must be a regular file, not a link or directory`);
    if (st.size === 0 || st.size > EVIDENCE_MAX_BYTES) {
      return fail('FIRST_USE_RECORD_INVALID', `screenshot is ${st.size} bytes (expected 1 to ${EVIDENCE_MAX_BYTES})`);
    }
    return { bytes: fs.readFileSync(fd) };
  } catch (e) {
    return fail('FIRST_USE_RECORD_INVALID', `cannot read screenshot ${src}: ${(e as Error).message}`);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

interface PreparedScreenshot { evidence: VisualScreenshotEvidence; bytes: Buffer; dest: string }

function prepareScreenshot(
  evidenceDir: string,
  index: number,
  entry: unknown,
  baseDir: string,
): Result<PreparedScreenshot> {
  if (!entry || typeof entry !== 'object') return fail('FIRST_USE_RECORD_INVALID', `screenshot ${index} must be an object with path and form_factor`);
  const raw = entry as Record<string, unknown>;
  const srcRaw = typeof raw.path === 'string' ? raw.path.trim() : '';
  const formFactor = cleanValue(raw.form_factor);
  if (!srcRaw) return fail('FIRST_USE_RECORD_INVALID', `screenshot ${index} needs a non-empty path`);
  if (!formFactor) return fail('FIRST_USE_RECORD_INVALID', `screenshot ${index} needs a non-empty target form_factor (for example "iPhone 17 Pro (393x852)" or "web desktop 1440x900")`);
  const src = path.resolve(baseDir, srcRaw);
  const ext = path.extname(src).toLowerCase();
  if (!(VISUAL_IMAGE_EXTS as readonly string[]).includes(ext)) {
    return fail('FIRST_USE_RECORD_INVALID', `screenshot ${index} (${srcRaw}) must be an image file (${VISUAL_IMAGE_EXTS.join(' ')})`);
  }
  const readRes = readRegularFileNoFollow(src);
  if ('error' in readRes) return readRes;
  const info = inspectImage(readRes.bytes, ext);
  if (!info) {
    return fail('FIRST_USE_RECORD_INVALID', `screenshot ${index} (${srcRaw}) is not a valid decodable ${ext.slice(1).toUpperCase()} image file`);
  }
  if (info.width < MIN_SCREENSHOT_DIMENSION || info.height < MIN_SCREENSHOT_DIMENSION) {
    return fail('FIRST_USE_RECORD_INVALID', `screenshot ${index} (${srcRaw}) dimensions ${info.width}x${info.height} are below ${MIN_SCREENSHOT_DIMENSION}x${MIN_SCREENSHOT_DIMENSION}`);
  }
  const digest = sha256(readRes.bytes);
  const fileName = `${index}-${digest.slice(0, 16)}${ext}`;
  const relFile = path.posix.join('visual-evidence', fileName);
  const screen = cleanValue(raw.screen) || plainLine(path.basename(src, ext)) || `screen-${index}`;
  return {
    evidence: { screen, form_factor: formFactor, file: relFile, sha256: digest, bytes: readRes.bytes.length, format: info.format, width: info.width, height: info.height },
    bytes: readRes.bytes,
    dest: path.join(evidenceDir, fileName),
  };
}

const HARDLINK_UNSUPPORTED_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EPERM']);

function verifyExistingScreenshot(item: PreparedScreenshot): Result<{ ok: true }> {
  const existing = readRegularFileNoFollow(item.dest);
  if ('error' in existing || sha256(existing.bytes) !== item.evidence.sha256) {
    return fail('FIRST_USE_RECORD_INVALID', `visual evidence collision or invalid target at ${item.evidence.file}`);
  }
  return { ok: true };
}

function writeScreenshotExclusive(item: PreparedScreenshot): Result<{ ok: true }> {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try { fd = fs.openSync(item.dest, flags, 0o666); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ELOOP') return verifyExistingScreenshot(item);
    throw e;
  }
  let closed = false, committed = false;
  try {
    let offset = 0;
    while (offset < item.bytes.length) {
      const written = fs.writeSync(fd, item.bytes, offset, item.bytes.length - offset);
      if (written <= 0) throw new Error(`short write to ${item.dest}`);
      offset += written;
    }
    closed = true;
    fs.closeSync(fd);
    committed = true;
    return { ok: true };
  } finally {
    if (!closed) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (!committed) { try { fs.unlinkSync(item.dest); } catch { /* ignore */ } }
  }
}

function commitScreenshot(item: PreparedScreenshot): Result<{ ok: true }> {
  const tmp = `${item.dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, item.bytes, { flag: 'wx' });
    try {
      fs.linkSync(tmp, item.dest);
      return { ok: true };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return verifyExistingScreenshot(item);
      if (code && HARDLINK_UNSUPPORTED_CODES.has(code)) return writeScreenshotExclusive(item);
      throw e;
    }
  } catch (e) {
    return fail('FIRST_USE_RECORD_INVALID', `cannot write ${item.dest}: ${(e as Error).message}`);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

function validateBenchmarks(raw: unknown): Result<{ benchmarks: VisualBenchmark[] }> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail('FIRST_USE_RECORD_INVALID', 'visual-gate needs at least one real reference app benchmark (source appllama or live-reference)');
  }
  const benchmarks: VisualBenchmark[] = [];
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== 'object') return fail('FIRST_USE_RECORD_INVALID', `benchmark ${i + 1} must be an object`);
    const b = item as Record<string, unknown>;
    const source = typeof b.source === 'string' ? b.source.trim().toLowerCase() : '';
    if (!(BENCHMARK_SOURCES as readonly string[]).includes(source)) {
      return fail('FIRST_USE_RECORD_INVALID', `benchmark ${i + 1} source must be ${BENCHMARK_SOURCES.join(' or ')}`);
    }
    const app = cleanValue(b.app);
    const refRes = cleanReference(b.reference);
    if ('tooLong' in refRes) {
      return fail('FIRST_USE_RECORD_INVALID', `benchmark ${i + 1} reference is ${refRes.tooLong} chars (max ${REFERENCE_MAX})`);
    }
    const notes = cleanValue(b.notes);
    if (!app || !refRes.value || !notes) {
      return fail('FIRST_USE_RECORD_INVALID', `benchmark ${i + 1} needs non-empty app, reference, and notes`);
    }
    benchmarks.push({ source: source as BenchmarkSource, app, reference: refRes.value, notes });
  }
  return { benchmarks };
}

function normalizeDigests(raw: unknown, label: string, expectedDigests: ReadonlySet<string>): Result<{ digests: string[] }> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail('FIRST_USE_RECORD_INVALID', `${label} must list screenshot_sha256s covering every captured screenshot`);
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const hex = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (!SHA256_HEX_RE.test(hex)) {
      return fail('FIRST_USE_RECORD_INVALID', `${label} has invalid screenshot_sha256 "${String(item)}" (expected 64-char hex sha256)`);
    }
    if (!expectedDigests.has(hex)) {
      return fail('FIRST_USE_RECORD_INVALID', `${label} cites screenshot sha256 ${hex.slice(0, 12)} which does not match this build's captured screenshots`);
    }
    if (!seen.has(hex)) {
      seen.add(hex);
      normalized.push(hex);
    }
  }
  for (const expected of expectedDigests) {
    if (!seen.has(expected)) {
      return fail('FIRST_USE_RECORD_INVALID', `${label} did not grade screenshot sha256 ${expected.slice(0, 12)}; every judge must evaluate every captured screenshot`);
    }
  }
  return { digests: normalized };
}

function validateJudges(
  raw: unknown,
  uiBuilder: { model: string; family: string },
  expectedDigests: ReadonlySet<string>,
): Result<{ judges: VisualJudge[] }> {
  const rec = recommendedVisualJudges(uiBuilder.family).join(' + ');
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail('FIRST_USE_SAME_FAMILY', `visual-gate needs at least two distinct recognized non-${uiBuilder.family} visual judge families (for example ${rec})`);
  }
  const judges: VisualJudge[] = [];
  const families = new Set<string>();
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== 'object') return fail('FIRST_USE_RECORD_INVALID', `judge ${i + 1} must be an object`);
    const j = item as Record<string, unknown>;
    const model = typeof j.model === 'string' ? j.model.trim() : '';
    if (!model) return fail('FIRST_USE_RECORD_INVALID', `judge ${i + 1} needs a model id`);
    const family = knownVisualJudgeFamily(model);
    if (!family) return fail('FIRST_USE_SAME_FAMILY', `unrecognized model family for visual judge ${model}; use a recognized provider/model such as ${rec}`);
    if (family === uiBuilder.family) {
      return fail('FIRST_USE_SAME_FAMILY', `visual judge ${model} is in the UI builder's provider family (${uiBuilder.family}); never let ${uiBuilder.family} grade ${uiBuilder.model} UI (use >=2 non-${uiBuilder.family} families such as ${rec})`);
    }
    const verdict = typeof j.verdict === 'string' ? j.verdict.trim().toLowerCase() : '';
    if (!(VISUAL_JUDGE_VERDICTS as readonly string[]).includes(verdict)) {
      return fail('FIRST_USE_RECORD_INVALID', `judge ${i + 1} (${model}) verdict must be ${VISUAL_JUDGE_VERDICTS.join(' or ')}`);
    }
    const summary = cleanValue(j.summary);
    if (!summary) return fail('FIRST_USE_RECORD_INVALID', `judge ${i + 1} (${model}) needs a non-empty summary`);
    const digests = normalizeDigests(j.screenshot_sha256s, `judge ${i + 1} (${model})`, expectedDigests);
    if ('error' in digests) return digests;
    families.add(family);
    judges.push({ model, family, verdict: verdict as VisualJudgeVerdict, summary, screenshot_sha256s: digests.digests });
  }
  if (families.size < 2) {
    return fail('FIRST_USE_SAME_FAMILY', `visual-gate needs at least two distinct recognized non-${uiBuilder.family} model families (for example ${rec}); found ${[...families].join(', ')}`);
  }
  return { judges };
}

function validateFindings(raw: unknown): Result<{ findings: VisualDefect[] }> {
  if (raw === undefined) return { findings: [] };
  if (!Array.isArray(raw)) return fail('FIRST_USE_RECORD_INVALID', 'findings must be an array');
  const findings: VisualDefect[] = [];
  const seenIds = new Set<string>();
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== 'object') return fail('FIRST_USE_RECORD_INVALID', `finding ${i + 1} must be an object`);
    const f = item as Record<string, unknown>;
    const id = cleanValue(f.id).slice(0, 64);
    if (!id) return fail('FIRST_USE_RECORD_INVALID', `finding ${i + 1} needs a non-empty id`);
    if (seenIds.has(id)) return fail('FIRST_USE_RECORD_INVALID', `duplicate finding id ${id}`);
    seenIds.add(id);
    const severity = typeof f.severity === 'string' ? f.severity.trim().toUpperCase() : '';
    if (!(VISUAL_DEFECT_SEVERITIES as readonly string[]).includes(severity)) {
      return fail('FIRST_USE_RECORD_INVALID', `finding ${id} severity must be ${VISUAL_DEFECT_SEVERITIES.join(', ')}`);
    }
    const category = typeof f.category === 'string' ? f.category.trim().toLowerCase() : '';
    if (!(VISUAL_DEFECT_CATEGORIES as readonly string[]).includes(category)) {
      return fail('FIRST_USE_RECORD_INVALID', `finding ${id} category must be ${VISUAL_DEFECT_CATEGORIES.join(', ')}`);
    }
    const status = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
    if (!(VISUAL_DEFECT_STATUSES as readonly string[]).includes(status)) {
      return fail('FIRST_USE_RECORD_INVALID', `finding ${id} status must be ${VISUAL_DEFECT_STATUSES.join(' or ')}`);
    }
    const summary = cleanValue(f.summary);
    if (!summary) return fail('FIRST_USE_RECORD_INVALID', `finding ${id} needs a non-empty summary`);
    const screen = cleanValue(f.screen);
    const resolution = cleanValue(f.resolution);
    if (status === 'resolved' && !resolution) {
      return fail('FIRST_USE_RECORD_INVALID', `resolved finding ${id} needs a non-empty resolution`);
    }
    findings.push({
      id,
      severity: severity as VisualDefectSeverity,
      category: category as VisualDefectCategory,
      status: status as VisualDefectStatus,
      summary,
      ...(screen ? { screen } : {}),
      ...(resolution ? { resolution } : {}),
    });
  }
  return { findings };
}

export interface RecordVisualGateInput {
  dir: string;
  input: unknown;
  baseDir?: string;
  now?: Date;
}

/**
 * Validates and records one pre-handoff visual & taste gate receipt bound to the
 * run's build_fingerprint and captured screenshot digests. Refuses before writing
 * on structural/binding gaps (and cleans up copied files on error). Open P0/P1
 * defects or failing judge verdicts write verdict="open" so handoff fails closed.
 */
export function recordVisualGate(o: RecordVisualGateInput): Result<{ receipt: VisualGateReceipt; file: string }> {
  const read = readManifest(o.dir);
  if ('error' in read) return read;
  const m = read.manifest;
  const uiBuilder = uiBuilderOf(m);
  if (!uiBuilder.family || modelFamily(uiBuilder.model) !== uiBuilder.family) {
    return fail('FIRST_USE_RECORD_INVALID', `manifest ui_builder (${uiBuilder.model}) does not match recorded family ${uiBuilder.family}`);
  }
  if (!o.input || typeof o.input !== 'object') {
    return fail('FIRST_USE_RECORD_INVALID', 'visual-gate input must be a JSON object with build_fingerprint, screenshots, benchmarks, judges, and optional findings');
  }
  const raw = o.input as Record<string, unknown>;
  const declaredFp = typeof raw.build_fingerprint === 'string' ? raw.build_fingerprint.trim() : '';
  if (!declaredFp) {
    return fail('FIRST_USE_RECORD_INVALID', `visual-gate requires build_fingerprint matching this run (${m.build.fingerprint})`);
  }
  if (declaredFp !== m.build.fingerprint) {
    return fail('FIRST_USE_RECORD_INVALID', `visual-gate build_fingerprint (${declaredFp}) does not match this run's build (${m.build.fingerprint})`);
  }
  if (!Array.isArray(raw.screenshots) || raw.screenshots.length === 0) {
    return fail('FIRST_USE_RECORD_INVALID', 'visual-gate needs at least one real target-form-factor screenshot');
  }
  const benchmarks = validateBenchmarks(raw.benchmarks);
  if ('error' in benchmarks) return benchmarks;
  const findings = validateFindings(raw.findings);
  if ('error' in findings) return findings;

  const evidenceDir = ensureContainedDir(o.dir, 'visual-evidence');
  if ('error' in evidenceDir) return evidenceDir;
  const receiptDir = ensureContainedDir(o.dir, 'visual-gate');
  if ('error' in receiptDir) return receiptDir;

  const baseDir = o.baseDir ?? process.cwd();
  const prepared: PreparedScreenshot[] = [];
  for (const [i, item] of raw.screenshots.entries()) {
    const prep = prepareScreenshot(evidenceDir.realSubdir, i + 1, item, baseDir);
    if ('error' in prep) return prep;
    prepared.push(prep);
  }

  const expectedDigests = new Set(prepared.map(p => p.evidence.sha256));
  const judges = validateJudges(raw.judges, uiBuilder, expectedDigests);
  if ('error' in judges) return judges;

  const existingDir = readVisualGateDir(o.dir);
  if (existingDir.unreadable.length > 0) {
    return fail('FIRST_USE_RECORD_INVALID', `cannot verify prior visual-gate history: unreadable visual-gate/${existingDir.unreadable.join(', visual-gate/')}`);
  }
  const priorMatching = existingDir.rows
    .filter(r => r.receipt.kind === 'first-use-visual-gate' && r.receipt.build_fingerprint === m.build.fingerprint)
    .sort(compareReceiptRows);
  const priorCarry = collectCarriedOpenDefects(priorMatching, findings.findings);
  if (priorCarry.invalid) return fail('FIRST_USE_RECORD_INVALID', priorCarry.invalid);

  for (const item of prepared) {
    const committed = commitScreenshot(item);
    if ('error' in committed) return committed;
  }

  const open_p0 = findings.findings.filter(f => f.severity === 'P0' && f.status === 'open').length;
  const open_p1 = findings.findings.filter(f => f.severity === 'P1' && f.status === 'open').length;
  const allJudgesPass = judges.judges.every(j => j.verdict === 'pass');
  const verdict: 'pass' | 'open' = open_p0 === 0 && open_p1 === 0 && priorCarry.omitted.length === 0 && allJudgesPass ? 'pass' : 'open';
  const at = o.now ?? new Date();
  const receipt: VisualGateReceipt = {
    schema_version: 1,
    kind: 'first-use-visual-gate',
    at: at.toISOString(),
    build_fingerprint: m.build.fingerprint,
    platform: m.build.platform,
    ui_builder: { model: uiBuilder.model, family: uiBuilder.family },
    verdict,
    screenshots: prepared.map(p => p.evidence),
    benchmarks: benchmarks.benchmarks,
    judges: judges.judges,
    findings: findings.findings,
    open_p0,
    open_p1,
  };

  const file = path.join(receiptDir.realSubdir, `${stamp(at)}-${crypto.randomBytes(3).toString('hex')}.json`);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return fail('FIRST_USE_RECORD_INVALID', `cannot write ${file}: ${(e as Error).message}`);
  }
  return { receipt, file };
}

interface StoredVisualGateRow {
  file: string;
  receipt: VisualGateReceipt;
}

function readVisualGateDir(runDir: string): { rows: StoredVisualGateRow[]; unreadable: string[] } {
  const rows: StoredVisualGateRow[] = [];
  const unreadable: string[] = [];
  let realRun: string;
  try { realRun = fs.realpathSync(runDir); } catch (e) {
    return { rows, unreadable: [`visual-gate (${(e as NodeJS.ErrnoException).code ?? 'unreadable'})`] };
  }
  const dir = path.join(realRun, 'visual-gate');
  let st: fs.Stats;
  try { st = fs.lstatSync(dir); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { rows, unreadable };
    return { rows, unreadable: [`visual-gate (${code ?? (e as Error).message})`] };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { rows, unreadable: ['visual-gate (not a regular directory)'] };
  }
  let realDir: string;
  try { realDir = fs.realpathSync(dir); } catch (e) {
    return { rows, unreadable: [`visual-gate (${(e as NodeJS.ErrnoException).code ?? 'unreadable'})`] };
  }
  if (realDir !== dir || !realDir.startsWith(realRun + path.sep)) {
    return { rows, unreadable: ['visual-gate (outside run directory)'] };
  }
  let names: string[];
  try { names = fs.readdirSync(realDir).filter(f => f.endsWith('.json')).sort(); } catch (e) {
    return { rows, unreadable: [`visual-gate (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`] };
  }
  for (const name of names) {
    const full = path.join(realDir, name);
    try {
      const fst = fs.lstatSync(full);
      if (fst.isSymbolicLink() || !fst.isFile()) { unreadable.push(name); continue; }
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as VisualGateReceipt;
      if (parsed && typeof parsed === 'object') rows.push({ file: name, receipt: parsed });
      else unreadable.push(name);
    } catch {
      unreadable.push(name);
    }
  }
  return { rows, unreadable };
}

function verifyStoredScreenshots(dir: string, screenshots: unknown): { reasons: string[]; digests: Set<string> } {
  const digests = new Set<string>();
  if (!Array.isArray(screenshots) || screenshots.length === 0) {
    return { reasons: ['visual_gate_screenshots_missing: record at least one real target-form-factor screenshot'], digests };
  }
  const reasons: string[] = [];
  let realRun: string;
  try { realRun = fs.realpathSync(dir); } catch {
    return { reasons: ['visual_gate_evidence_stale: run directory cannot be resolved'], digests };
  }
  const evidenceRoot = path.join(realRun, 'visual-evidence');
  let evSt: fs.Stats | undefined;
  try { evSt = fs.lstatSync(evidenceRoot); } catch { /* missing */ }
  if (!evSt || evSt.isSymbolicLink() || !evSt.isDirectory()) {
    return { reasons: ['visual_gate_evidence_stale: visual-evidence/ is missing or not a real directory'], digests };
  }
  let realEvidenceRoot: string;
  try { realEvidenceRoot = fs.realpathSync(evidenceRoot); } catch {
    return { reasons: ['visual_gate_evidence_stale: visual-evidence/ cannot be resolved'], digests };
  }
  if (realEvidenceRoot !== evidenceRoot || !realEvidenceRoot.startsWith(realRun + path.sep)) {
    return { reasons: ['visual_gate_evidence_stale: visual-evidence/ escapes run directory'], digests };
  }

  for (const [i, item] of screenshots.entries()) {
    const s = (item && typeof item === 'object' ? item : {}) as Partial<VisualScreenshotEvidence>;
    if (!cleanValue(s.form_factor)) {
      reasons.push(`visual_gate_screenshots_missing: screenshot ${i + 1} has no target form_factor`);
      continue;
    }
    const rel = typeof s.file === 'string' ? s.file : '';
    const base = rel.startsWith('visual-evidence/') ? rel.slice('visual-evidence/'.length) : '';
    if (!base || base.includes('/') || base.includes('\\') || base === '.' || base === '..') {
      reasons.push(`visual_gate_evidence_stale: screenshot ${i + 1} path is outside visual-evidence/`);
      continue;
    }
    const abs = path.join(realEvidenceRoot, base);
    const readRes = readRegularFileNoFollow(abs);
    if ('error' in readRes) {
      reasons.push(`visual_gate_evidence_stale: screenshot ${i + 1} (${rel}) is missing, linked, or unreadable`);
      continue;
    }
    const info = inspectImage(readRes.bytes, path.extname(abs).toLowerCase());
    const digest = sha256(readRes.bytes);
    if (
      !info
      || info.format !== s.format
      || info.width !== s.width
      || info.height !== s.height
      || info.width < MIN_SCREENSHOT_DIMENSION
      || info.height < MIN_SCREENSHOT_DIMENSION
      || readRes.bytes.length !== s.bytes
      || digest !== s.sha256
    ) {
      reasons.push(`visual_gate_evidence_stale: screenshot ${i + 1} (${rel}) failed image, dimension, or digest verification`);
      continue;
    }
    digests.add(digest);
  }
  return { reasons, digests };
}

function verifyStoredJudges(
  judges: unknown,
  uiBuilder: { model: string; family: string },
  verifiedDigests: ReadonlySet<string>,
): string[] {
  const rec = recommendedVisualJudges(uiBuilder.family).join(' + ');
  if (!Array.isArray(judges) || judges.length === 0) {
    return [`visual_gate_insufficient_judges: needs >=2 distinct recognized non-${uiBuilder.family} visual judge families (${rec})`];
  }
  const reasons: string[] = [];
  const families = new Set<string>();
  const failed: string[] = [];
  for (const [i, item] of judges.entries()) {
    const j = (item && typeof item === 'object' ? item : {}) as Partial<VisualJudge>;
    const model = typeof j.model === 'string' ? j.model.trim() : '';
    const family = model ? knownVisualJudgeFamily(model) : undefined;
    if (!model || !family || j.family !== family) {
      reasons.push(`visual_gate_invalid: judge ${i + 1} (${model || 'missing'}) has an unrecognized or mismatched model family`);
      continue;
    }
    if (family === uiBuilder.family) {
      reasons.push(`visual_gate_same_family_judge: ${model} belongs to UI builder family ${uiBuilder.family}`);
      continue;
    }
    if (!cleanValue(j.summary) || (j.verdict !== 'pass' && j.verdict !== 'fail')) {
      reasons.push(`visual_gate_invalid: judge ${i + 1} (${model}) has an invalid verdict or missing summary`);
      continue;
    }
    if (!Array.isArray(j.screenshot_sha256s) || j.screenshot_sha256s.length === 0) {
      reasons.push(`visual_gate_invalid: judge ${i + 1} (${model}) is missing screenshot_sha256s`);
      continue;
    }
    if (verifiedDigests.size > 0) {
      const checkedDigests = normalizeDigests(j.screenshot_sha256s, `judge ${i + 1} (${model})`, verifiedDigests);
      if ('error' in checkedDigests) {
        reasons.push(`visual_gate_invalid: ${checkedDigests.error.detail}`);
        continue;
      }
    }
    families.add(family);
    if (j.verdict === 'fail') failed.push(`${model}: ${j.summary}`);
  }
  if (families.size < 2) {
    reasons.push(`visual_gate_insufficient_judges: found ${families.size} distinct recognized non-${uiBuilder.family} judge famil${families.size === 1 ? 'y' : 'ies'} (${[...families].join(', ') || 'none'}); need >=2 (${rec})`);
  }
  if (failed.length > 0) {
    reasons.push(`visual_gate_judge_failed: ${failed.join('; ')}`);
  }
  return reasons;
}

const safeAt = (v: unknown): string => (typeof v === 'string' ? v : '');
const compareReceiptRows = (a: StoredVisualGateRow, b: StoredVisualGateRow) =>
  safeAt(a.receipt.at).localeCompare(safeAt(b.receipt.at)) || a.file.localeCompare(b.file);

function collectCarriedOpenDefects(
  priorSorted: StoredVisualGateRow[],
  currentFindings: VisualDefect[],
): { omitted: VisualDefect[]; invalid?: string } {
  const carriedOpen = new Map<string, VisualDefect>();
  for (const row of priorSorted) {
    if (typeof row.receipt.at !== 'string' || Number.isNaN(Date.parse(row.receipt.at))) {
      return { omitted: [], invalid: `earlier receipt ${row.file} has invalid timestamp` };
    }
    if (!Array.isArray(row.receipt.findings)) {
      return { omitted: [], invalid: `earlier receipt ${row.file} is missing findings array` };
    }
    const parsed = validateFindings(row.receipt.findings);
    if ('error' in parsed) return { omitted: [], invalid: `earlier receipt ${row.file} has invalid findings: ${parsed.error.detail}` };
    const rowOpenP0 = parsed.findings.filter(f => f.severity === 'P0' && f.status === 'open').length;
    const rowOpenP1 = parsed.findings.filter(f => f.severity === 'P1' && f.status === 'open').length;
    if (row.receipt.open_p0 !== rowOpenP0 || row.receipt.open_p1 !== rowOpenP1) {
      return { omitted: [], invalid: `earlier receipt ${row.file} open defect counts (${String(row.receipt.open_p0)} P0, ${String(row.receipt.open_p1)} P1) do not match findings` };
    }
    for (const f of parsed.findings) {
      if (f.severity !== 'P0' && f.severity !== 'P1') continue;
      if (f.status === 'open') carriedOpen.set(f.id, f);
      else if (f.status === 'resolved' && f.resolution) carriedOpen.delete(f.id);
    }
  }
  const currentOpenIds = new Set<string>();
  for (const f of currentFindings) {
    if (f.severity !== 'P0' && f.severity !== 'P1') continue;
    if (f.status === 'open') { carriedOpen.set(f.id, f); currentOpenIds.add(f.id); }
    else if (f.status === 'resolved' && f.resolution) carriedOpen.delete(f.id);
  }
  return { omitted: [...carriedOpen.values()].filter(f => !currentOpenIds.has(f.id)) };
}

function verifyStoredFindings(matchingSorted: StoredVisualGateRow[], latest: VisualGateReceipt): string[] {
  if (!Array.isArray(latest.findings)) return ['visual_gate_invalid: findings must be an array'];
  const checked = validateFindings(latest.findings);
  if ('error' in checked) return [`visual_gate_invalid: ${checked.error.detail}`];
  const reasons: string[] = [];
  const openP0 = checked.findings.filter(f => f.severity === 'P0' && f.status === 'open');
  const openP1 = checked.findings.filter(f => f.severity === 'P1' && f.status === 'open');
  if (latest.open_p0 !== openP0.length || latest.open_p1 !== openP1.length) {
    reasons.push(`visual_gate_invalid: open defect counts (${latest.open_p0} P0, ${latest.open_p1} P1) do not match findings (${openP0.length} P0, ${openP1.length} P1)`);
  }
  if (openP0.length > 0 || openP1.length > 0) {
    const first = openP0[0] ?? openP1[0]!;
    reasons.push(`visual_gate_open_defects: ${openP0.length} P0 and ${openP1.length} P1 unresolved visual/layout/truncation/taste defect(s); first: ${first.severity} [${first.category}] ${first.id}: ${first.summary}`);
  }
  const carry = collectCarriedOpenDefects(matchingSorted.slice(0, -1), checked.findings);
  if (carry.invalid) reasons.push(`visual_gate_invalid: ${carry.invalid}`);
  if (carry.omitted.length > 0) {
    const first = carry.omitted[0]!;
    reasons.push(`visual_gate_open_defects: ${carry.omitted.length} earlier P0/P1 defect(s) omitted without explicit resolution; first: ${first.severity} [${first.category}] ${first.id}: ${first.summary}`);
  }
  return reasons;
}

/**
 * Verifies the pre-handoff visual & taste gate for decide(). Required on all UI
 * platforms (ios, android, web, macos) and on server builds that explicitly opted in.
 */
export function checkVisualGate(dir: string, m: Manifest): VisualGateCheckResult {
  const vgDir = readVisualGateDir(dir);
  const reasons: string[] = [];
  if (vgDir.unreadable.length > 0) {
    reasons.push(`record_unreadable: visual-gate/${vgDir.unreadable.join(', visual-gate/')}`);
  }
  const required = isUiPlatform(m.build.platform) || m.play.visual_gate === true || vgDir.rows.length > 0 || vgDir.unreadable.length > 0;
  if (!required) return { reasons: [] };

  const uiBuilder = uiBuilderOf(m);
  const rec = recommendedVisualJudges(uiBuilder.family).join(' + ');
  if (vgDir.rows.length === 0) {
    reasons.push(`visual_gate_unchecked: record target-form-factor screenshots, reference benchmark, >=2 non-${uiBuilder.family} visual judges (${rec}), and zero open P0/P1 defects with gstack-first-use visual-gate --run <dir>`);
    return { reasons };
  }

  const matchingSorted = vgDir.rows
    .filter(r => r.receipt.kind === 'first-use-visual-gate' && r.receipt.build_fingerprint === m.build.fingerprint)
    .sort(compareReceiptRows);
  if (matchingSorted.length === 0) {
    const latest = [...vgDir.rows].sort(compareReceiptRows).at(-1);
    reasons.push(`visual_gate_stale_build: newest visual-gate receipt targets build ${latest?.receipt.build_fingerprint ?? 'unknown'}, not ${m.build.fingerprint}; rerun gstack-first-use visual-gate --run <dir>`);
    return { reasons };
  }

  const receipt = matchingSorted.at(-1)!.receipt;
  if (!uiBuilder.family || modelFamily(uiBuilder.model) !== uiBuilder.family) {
    reasons.push(`visual_gate_invalid: manifest ui_builder (${uiBuilder.model}) does not match family ${uiBuilder.family}`);
  }
  if (receipt.schema_version !== 1 || receipt.kind !== 'first-use-visual-gate' || receipt.platform !== m.build.platform || typeof receipt.at !== 'string' || Number.isNaN(Date.parse(receipt.at))) {
    reasons.push('visual_gate_invalid: receipt schema, kind, timestamp, or platform does not match manifest');
  }
  if (!receipt.ui_builder || receipt.ui_builder.family !== uiBuilder.family || modelFamily(receipt.ui_builder.model ?? '') !== uiBuilder.family) {
    reasons.push(`visual_gate_invalid: receipt ui_builder does not match manifest UI builder family (${uiBuilder.family})`);
  }
  const shots = verifyStoredScreenshots(dir, receipt.screenshots);
  reasons.push(...shots.reasons);
  const bench = validateBenchmarks(receipt.benchmarks);
  if ('error' in bench) reasons.push(`visual_gate_benchmark_missing: ${bench.error.detail}`);
  reasons.push(...verifyStoredJudges(receipt.judges, uiBuilder, shots.digests));
  reasons.push(...verifyStoredFindings(matchingSorted, receipt));
  if (receipt.verdict !== 'pass' && receipt.verdict !== 'open') {
    reasons.push(`visual_gate_invalid: unknown visual-gate verdict (${String(receipt.verdict)})`);
  } else if (receipt.verdict !== 'pass' && reasons.length === 0) {
    reasons.push('visual_gate_invalid: receipt verdict is open');
  }
  return { reasons, receipt };
}
