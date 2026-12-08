/**
 * first-use-visual-gate — Pre-handoff visual & taste gate for UI platforms
 * (ios, android, web, macos; docs/first-use-check.md).
 *
 * Enforces four fail-closed requirements before a first build or major UI/UX
 * milestone reaches the owner:
 *   1. Real target-form-factor image screenshots verified by magic bytes and hashed.
 *   2. Structured benchmark against real top-grossing reference apps (Appllama MCP
 *      or documented live references).
 *   3. Independent cross-modal visual evaluation by >= 2 distinct non-builder model
 *      families (e.g. google/gemini-4-carbon + openai/gpt-6.2-astra for Anthropic UI),
 *      failing closed if any judge shares the UI builder's provider family.
 *   4. Zero unresolved P0/P1 visual, layout, truncation, or taste defects.
 *
 * Server builds are exempt unless opted in via play.visual_gate: true or a
 * recorded visual-gate receipt.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EVIDENCE_MAX_BYTES,
  modelFamily,
  plainLine,
  readManifest,
  type BuildId,
  type FirstUseCode,
  type FirstUseError,
  type Manifest,
} from './first-use';

export const UI_PLATFORMS = ['ios', 'android', 'web', 'macos'] as const;
export type UiPlatform = typeof UI_PLATFORMS[number];
export const isUiPlatform = (platform: string | undefined): platform is UiPlatform =>
  (UI_PLATFORMS as readonly string[]).includes(platform ?? '');

export const VISUAL_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.heif'] as const;
export type VisualImageFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'heic';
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

export interface VisualScreenshotInput {
  path: string;
  form_factor: string;
  screen?: string;
}

export interface VisualScreenshotEvidence {
  screen: string;
  form_factor: string;
  file: string;
  sha256: string;
  bytes: number;
  format: VisualImageFormat;
}

export interface VisualBenchmark {
  source: BenchmarkSource;
  app: string;
  reference: string;
  notes: string;
}

export interface VisualJudgeInput {
  model: string;
  verdict: VisualJudgeVerdict;
  summary: string;
}

export interface VisualJudge extends VisualJudgeInput {
  family: string;
}

export interface VisualDefect {
  id: string;
  severity: VisualDefectSeverity;
  category: VisualDefectCategory;
  status: VisualDefectStatus;
  summary: string;
  screen?: string;
  resolution?: string;
}

export interface VisualGateInput {
  screenshots: VisualScreenshotInput[];
  benchmarks: VisualBenchmark[];
  judges: VisualJudgeInput[];
  findings?: VisualDefect[];
}

export interface VisualGateReceipt {
  schema_version: 1;
  kind: 'first-use-visual-gate';
  at: string;
  build_fingerprint: string;
  platform: BuildId['platform'];
  ui_builder: { model: string; family: string };
  verdict: 'pass' | 'open';
  screenshots: VisualScreenshotEvidence[];
  benchmarks: VisualBenchmark[];
  judges: VisualJudge[];
  findings: VisualDefect[];
  open_p0: number;
  open_p1: number;
}

export interface VisualGateCheckResult {
  reasons: string[];
  receipt?: VisualGateReceipt;
}

type Result<T> = T | { error: FirstUseError };
const fail = (code: FirstUseCode, detail: string) => ({ error: { code, detail } });
const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '');

const PLACEHOLDER_RE = /^(?:none|n\/a|na|tbd|todo|null|unknown|-+|--+|placeholder)$/i;
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

function cleanValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = plainLine(raw);
  return cleaned && !PLACEHOLDER_RE.test(cleaned) ? cleaned : '';
}

export function uiBuilderOf(manifest: Pick<Manifest, 'builder' | 'ui_builder'>): { model: string; family: string } {
  return manifest.ui_builder ?? manifest.builder;
}

export function recommendedVisualJudges(uiBuilderFamily: string): [string, string] {
  if (uiBuilderFamily === 'google') return ['anthropic/claude-opus-5-5', 'openai/gpt-6.2-astra'];
  if (uiBuilderFamily === 'openai') return ['google/gemini-4-carbon', 'anthropic/claude-opus-5-5'];
  return ['google/gemini-4-carbon', 'openai/gpt-6.2-astra'];
}

/** Validates that file bytes match the declared raster image extension. */
export function detectImageFormat(bytes: Buffer, ext: string): VisualImageFormat | undefined {
  const lower = ext.toLowerCase();
  if (lower === '.png') {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    return bytes.length >= 8 && sig.every((b, i) => bytes[i] === b) ? 'png' : undefined;
  }
  if (lower === '.jpg' || lower === '.jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'jpeg' : undefined;
  }
  if (lower === '.gif') {
    if (bytes.length < 6) return undefined;
    const hdr = bytes.subarray(0, 6).toString('ascii');
    return hdr === 'GIF87a' || hdr === 'GIF89a' ? 'gif' : undefined;
  }
  if (lower === '.webp') {
    return bytes.length >= 12
      && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP' ? 'webp' : undefined;
  }
  if (lower === '.heic' || lower === '.heif') {
    if (bytes.length < 12 || bytes.subarray(4, 8).toString('ascii') !== 'ftyp') return undefined;
    return HEIC_BRANDS.has(bytes.subarray(8, 12).toString('ascii')) ? 'heic' : undefined;
  }
  return undefined;
}

function copyScreenshot(
  dir: string,
  index: number,
  entry: unknown,
  baseDir: string,
): Result<{ evidence: VisualScreenshotEvidence }> {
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
  let st: fs.Stats;
  try { st = fs.lstatSync(src); } catch { return fail('FIRST_USE_RECORD_INVALID', `no screenshot file at ${srcRaw}`); }
  if (!st.isFile()) return fail('FIRST_USE_RECORD_INVALID', `screenshot ${index} (${srcRaw}) must be a regular file, not a link or directory`);
  if (st.size === 0 || st.size > EVIDENCE_MAX_BYTES) {
    return fail('FIRST_USE_RECORD_INVALID', `screenshot ${index} is ${st.size} bytes (expected 1 to ${EVIDENCE_MAX_BYTES})`);
  }
  let bytes: Buffer;
  try { bytes = fs.readFileSync(src); } catch (e) { return fail('FIRST_USE_RECORD_INVALID', `cannot read screenshot ${srcRaw}: ${(e as Error).message}`); }
  const format = detectImageFormat(bytes, ext);
  if (!format) {
    return fail('FIRST_USE_RECORD_INVALID', `screenshot ${index} (${srcRaw}) is not a valid ${ext.slice(1).toUpperCase()} image file`);
  }
  const digest = sha256(bytes);
  const relFile = path.posix.join('visual-evidence', `${index}-${digest.slice(0, 16)}${ext}`);
  const dest = path.join(dir, relFile);
  try {
    fs.mkdirSync(path.join(dir, 'visual-evidence'), { recursive: true });
    if (!fs.existsSync(dest)) {
      fs.writeFileSync(dest, bytes, { flag: 'wx' });
    } else {
      const existing = fs.readFileSync(dest);
      if (sha256(existing) !== digest) return fail('FIRST_USE_RECORD_INVALID', `visual evidence collision at ${relFile}`);
    }
  } catch (e) {
    return fail('FIRST_USE_RECORD_INVALID', `cannot write ${dest}: ${(e as Error).message}`);
  }
  const screen = cleanValue(raw.screen) || plainLine(path.basename(src, ext)) || `screen-${index}`;
  return { evidence: { screen, form_factor: formFactor, file: relFile, sha256: digest, bytes: bytes.length, format } };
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
    const reference = cleanValue(b.reference);
    const notes = cleanValue(b.notes);
    if (!app || !reference || !notes) {
      return fail('FIRST_USE_RECORD_INVALID', `benchmark ${i + 1} needs non-empty app, reference, and notes`);
    }
    benchmarks.push({ source: source as BenchmarkSource, app, reference, notes });
  }
  return { benchmarks };
}

function validateJudges(raw: unknown, uiBuilder: { model: string; family: string }): Result<{ judges: VisualJudge[] }> {
  const rec = recommendedVisualJudges(uiBuilder.family).join(' + ');
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail('FIRST_USE_SAME_FAMILY', `visual-gate needs at least two distinct non-${uiBuilder.family} visual judge families (for example ${rec})`);
  }
  const judges: VisualJudge[] = [];
  const families = new Set<string>();
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== 'object') return fail('FIRST_USE_RECORD_INVALID', `judge ${i + 1} must be an object`);
    const j = item as Record<string, unknown>;
    const model = typeof j.model === 'string' ? j.model.trim() : '';
    if (!model) return fail('FIRST_USE_RECORD_INVALID', `judge ${i + 1} needs a model id`);
    const family = modelFamily(model);
    if (!family) return fail('FIRST_USE_SAME_FAMILY', `unknown model family for visual judge ${model}`);
    if (family === uiBuilder.family) {
      return fail('FIRST_USE_SAME_FAMILY', `visual judge ${model} is in the UI builder's provider family (${uiBuilder.family}); never let ${uiBuilder.family} grade ${uiBuilder.model} UI (use >=2 non-${uiBuilder.family} families such as ${rec})`);
    }
    const verdict = typeof j.verdict === 'string' ? j.verdict.trim().toLowerCase() : '';
    if (!(VISUAL_JUDGE_VERDICTS as readonly string[]).includes(verdict)) {
      return fail('FIRST_USE_RECORD_INVALID', `judge ${i + 1} (${model}) verdict must be ${VISUAL_JUDGE_VERDICTS.join(' or ')}`);
    }
    const summary = cleanValue(j.summary);
    if (!summary) return fail('FIRST_USE_RECORD_INVALID', `judge ${i + 1} (${model}) needs a non-empty summary`);
    families.add(family);
    judges.push({ model, family, verdict: verdict as VisualJudgeVerdict, summary });
  }
  if (families.size < 2) {
    return fail('FIRST_USE_SAME_FAMILY', `visual-gate needs at least two distinct non-${uiBuilder.family} model families (for example ${rec}); found ${[...families].join(', ')}`);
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
 * run's build_fingerprint. Structural gaps (missing screenshots, non-image files,
 * missing benchmark, same-family or <2 non-builder judge families) refuse before
 * writing. Open P0/P1 defects or a failing judge verdict are written with
 * verdict="open" so handoff fails closed until resolved.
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
    return fail('FIRST_USE_RECORD_INVALID', 'visual-gate input must be a JSON object with screenshots, benchmarks, judges, and optional findings');
  }
  const raw = o.input as Record<string, unknown>;
  if (!Array.isArray(raw.screenshots) || raw.screenshots.length === 0) {
    return fail('FIRST_USE_RECORD_INVALID', 'visual-gate needs at least one real target-form-factor screenshot');
  }
  const benchmarks = validateBenchmarks(raw.benchmarks);
  if ('error' in benchmarks) return benchmarks;
  const judges = validateJudges(raw.judges, uiBuilder);
  if ('error' in judges) return judges;
  const findings = validateFindings(raw.findings);
  if ('error' in findings) return findings;

  const baseDir = o.baseDir ?? process.cwd();
  const screenshots: VisualScreenshotEvidence[] = [];
  for (const [i, item] of raw.screenshots.entries()) {
    const copied = copyScreenshot(o.dir, i + 1, item, baseDir);
    if ('error' in copied) return copied;
    screenshots.push(copied.evidence);
  }

  const open_p0 = findings.findings.filter(f => f.severity === 'P0' && f.status === 'open').length;
  const open_p1 = findings.findings.filter(f => f.severity === 'P1' && f.status === 'open').length;
  const allJudgesPass = judges.judges.every(j => j.verdict === 'pass');
  const verdict: 'pass' | 'open' = open_p0 === 0 && open_p1 === 0 && allJudgesPass ? 'pass' : 'open';
  const at = o.now ?? new Date();
  const receipt: VisualGateReceipt = {
    schema_version: 1,
    kind: 'first-use-visual-gate',
    at: at.toISOString(),
    build_fingerprint: m.build.fingerprint,
    platform: m.build.platform,
    ui_builder: { model: uiBuilder.model, family: uiBuilder.family },
    verdict,
    screenshots,
    benchmarks: benchmarks.benchmarks,
    judges: judges.judges,
    findings: findings.findings,
    open_p0,
    open_p1,
  };

  const file = path.join(o.dir, 'visual-gate', `${stamp(at)}-${crypto.randomBytes(3).toString('hex')}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* directory unusable */ }
    return fail('FIRST_USE_RECORD_INVALID', `cannot write ${file}: ${(e as Error).message}`);
  }
  return { receipt, file };
}

function readVisualGateDir(dir: string): { rows: VisualGateReceipt[]; unreadable: string[] } {
  const rows: VisualGateReceipt[] = [];
  const unreadable: string[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort(); } catch { /* none yet */ }
  for (const name of names) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as VisualGateReceipt;
      if (parsed && typeof parsed === 'object') rows.push(parsed);
      else unreadable.push(name);
    } catch {
      unreadable.push(name);
    }
  }
  return { rows, unreadable };
}

function verifyStoredScreenshots(dir: string, screenshots: unknown): string[] {
  if (!Array.isArray(screenshots) || screenshots.length === 0) {
    return ['visual_gate_screenshots_missing: record at least one real target-form-factor screenshot'];
  }
  const reasons: string[] = [];
  const evidenceRoot = path.resolve(dir, 'visual-evidence');
  for (const [i, item] of screenshots.entries()) {
    const s = (item && typeof item === 'object' ? item : {}) as Partial<VisualScreenshotEvidence>;
    if (!cleanValue(s.form_factor)) {
      reasons.push(`visual_gate_screenshots_missing: screenshot ${i + 1} has no target form_factor`);
      continue;
    }
    const rel = typeof s.file === 'string' ? s.file : '';
    const abs = rel ? path.resolve(dir, rel) : '';
    if (!rel || path.isAbsolute(rel) || !abs.startsWith(evidenceRoot + path.sep)) {
      reasons.push(`visual_gate_evidence_stale: screenshot ${i + 1} path is outside visual-evidence/`);
      continue;
    }
    let st: fs.Stats | undefined;
    try { st = fs.lstatSync(abs); } catch { /* missing */ }
    if (!st || !st.isFile()) {
      reasons.push(`visual_gate_evidence_stale: screenshot ${i + 1} (${rel}) is missing or not a regular file`);
      continue;
    }
    let bytes: Buffer;
    try { bytes = fs.readFileSync(abs); } catch {
      reasons.push(`visual_gate_evidence_stale: screenshot ${i + 1} (${rel}) cannot be read`);
      continue;
    }
    const fmt = detectImageFormat(bytes, path.extname(abs).toLowerCase());
    if (!fmt || fmt !== s.format || bytes.length !== s.bytes || sha256(bytes) !== s.sha256) {
      reasons.push(`visual_gate_evidence_stale: screenshot ${i + 1} (${rel}) failed image or digest verification`);
    }
  }
  return reasons;
}

function verifyStoredJudges(judges: unknown, uiBuilder: { model: string; family: string }): string[] {
  const rec = recommendedVisualJudges(uiBuilder.family).join(' + ');
  if (!Array.isArray(judges) || judges.length === 0) {
    return [`visual_gate_insufficient_judges: needs >=2 distinct non-${uiBuilder.family} visual judge families (${rec})`];
  }
  const reasons: string[] = [];
  const families = new Set<string>();
  const failed: string[] = [];
  for (const [i, item] of judges.entries()) {
    const j = (item && typeof item === 'object' ? item : {}) as Partial<VisualJudge>;
    const model = typeof j.model === 'string' ? j.model.trim() : '';
    const family = model ? modelFamily(model) : undefined;
    if (!model || !family || j.family !== family) {
      reasons.push(`visual_gate_invalid: judge ${i + 1} (${model || 'missing'}) has an unknown or mismatched model family`);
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
    families.add(family);
    if (j.verdict === 'fail') failed.push(`${model}: ${j.summary}`);
  }
  if (families.size < 2) {
    reasons.push(`visual_gate_insufficient_judges: found ${families.size} distinct non-${uiBuilder.family} judge famil${families.size === 1 ? 'y' : 'ies'} (${[...families].join(', ') || 'none'}); need >=2 (${rec})`);
  }
  if (failed.length > 0) {
    reasons.push(`visual_gate_judge_failed: ${failed.join('; ')}`);
  }
  return reasons;
}

function verifyStoredFindings(receipt: VisualGateReceipt): string[] {
  const checked = validateFindings(receipt.findings);
  if ('error' in checked) return [`visual_gate_invalid: ${checked.error.detail}`];
  const reasons: string[] = [];
  const openP0 = checked.findings.filter(f => f.severity === 'P0' && f.status === 'open');
  const openP1 = checked.findings.filter(f => f.severity === 'P1' && f.status === 'open');
  if (receipt.open_p0 !== openP0.length || receipt.open_p1 !== openP1.length) {
    reasons.push(`visual_gate_invalid: open defect counts (${receipt.open_p0} P0, ${receipt.open_p1} P1) do not match findings (${openP0.length} P0, ${openP1.length} P1)`);
  }
  if (openP0.length > 0 || openP1.length > 0) {
    const first = openP0[0] ?? openP1[0]!;
    reasons.push(`visual_gate_open_defects: ${openP0.length} P0 and ${openP1.length} P1 unresolved visual/layout/truncation/taste defect(s); first: ${first.severity} [${first.category}] ${first.id}: ${first.summary}`);
  }
  return reasons;
}

/**
 * Verifies the pre-handoff visual & taste gate for decide(). Required on all UI
 * platforms (ios, android, web, macos) and on server builds that explicitly opted in.
 */
export function checkVisualGate(dir: string, m: Manifest): VisualGateCheckResult {
  const vgDir = readVisualGateDir(path.join(dir, 'visual-gate'));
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

  const sortNewest = (rows: VisualGateReceipt[]) => [...rows].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')).at(-1);
  const matching = vgDir.rows.filter(r => r.kind === 'first-use-visual-gate' && r.build_fingerprint === m.build.fingerprint);
  if (matching.length === 0) {
    const latest = sortNewest(vgDir.rows);
    reasons.push(`visual_gate_stale_build: newest visual-gate receipt targets build ${latest?.build_fingerprint ?? 'unknown'}, not ${m.build.fingerprint}; rerun gstack-first-use visual-gate --run <dir>`);
    return { reasons };
  }

  const receipt = sortNewest(matching)!;
  if (!uiBuilder.family || modelFamily(uiBuilder.model) !== uiBuilder.family) {
    reasons.push(`visual_gate_invalid: manifest ui_builder (${uiBuilder.model}) does not match family ${uiBuilder.family}`);
  }
  if (receipt.schema_version !== 1 || receipt.kind !== 'first-use-visual-gate' || receipt.platform !== m.build.platform || typeof receipt.at !== 'string' || Number.isNaN(Date.parse(receipt.at))) {
    reasons.push('visual_gate_invalid: receipt schema, kind, timestamp, or platform does not match manifest');
  }
  if (!receipt.ui_builder || receipt.ui_builder.family !== uiBuilder.family || modelFamily(receipt.ui_builder.model ?? '') !== uiBuilder.family) {
    reasons.push(`visual_gate_invalid: receipt ui_builder does not match manifest UI builder family (${uiBuilder.family})`);
  }
  reasons.push(...verifyStoredScreenshots(dir, receipt.screenshots));
  const bench = validateBenchmarks(receipt.benchmarks);
  if ('error' in bench) reasons.push(`visual_gate_benchmark_missing: ${bench.error.detail}`);
  reasons.push(...verifyStoredJudges(receipt.judges, uiBuilder));
  reasons.push(...verifyStoredFindings(receipt));
  if (receipt.verdict !== 'pass' && receipt.verdict !== 'open') {
    reasons.push(`visual_gate_invalid: unknown visual-gate verdict (${String(receipt.verdict)})`);
  } else if (receipt.verdict !== 'pass' && reasons.length === 0) {
    reasons.push('visual_gate_invalid: receipt verdict is open');
  }
  return { reasons, receipt };
}

function splitFirst(value: string, sep: string, count: number): string[] {
  const parts: string[] = [];
  let rest = value;
  for (let i = 0; i < count; i++) {
    const idx = rest.indexOf(sep);
    if (idx < 0) break;
    parts.push(rest.slice(0, idx));
    rest = rest.slice(idx + sep.length);
  }
  parts.push(rest);
  return parts;
}

function allFlagValues(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length) {
      out.push(argv[i + 1]!);
      i++;
    }
  }
  return out;
}

function firstFlagValue(argv: string[], name: string): string | undefined {
  return allFlagValues(argv, name)[0];
}

export interface ParsedVisualGateCli {
  input: unknown;
  baseDir: string;
}

/** Parses either --spec <json> or inline repeatable visual-gate CLI flags. */
export function parseVisualGateCli(argv: string[]): ParsedVisualGateCli | { usage: string } | { error: FirstUseError } {
  const hasSpecFlag = argv.includes('--spec');
  const specPath = firstFlagValue(argv, '--spec');
  if (hasSpecFlag && (!specPath || specPath.startsWith('--'))) {
    return { usage: '--spec needs a path to a JSON file' };
  }
  const inlineFlags = ['--screenshot', '--form-factor', '--benchmark', '--benchmark-source', '--benchmark-app', '--benchmark-ref', '--benchmark-notes', '--judge', '--defect'];
  const hasInline = inlineFlags.some(f => argv.includes(f));
  if (specPath && hasInline) {
    return { usage: 'visual-gate accepts either --spec <file.json> or inline flags, not both' };
  }
  if (specPath) {
    let parsed: unknown;
    try { parsed = JSON.parse(fs.readFileSync(specPath, 'utf8')); } catch {
      return fail('FIRST_USE_RECORD_INVALID', `${specPath} is not a readable JSON visual-gate spec`);
    }
    return { input: parsed, baseDir: path.dirname(path.resolve(specPath)) };
  }
  if (!hasInline) {
    return { usage: 'visual-gate needs --spec <visual-gate.json> or --screenshot, --form-factor, --benchmark, and --judge flags' };
  }
  const sharedFormFactor = firstFlagValue(argv, '--form-factor') ?? '';
  const screenshots = allFlagValues(argv, '--screenshot').map(raw => {
    if (!raw.includes('|')) return { path: raw, form_factor: sharedFormFactor };
    const [imgPath, formFactor, screen] = splitFirst(raw, '|', 2);
    return { path: imgPath ?? '', form_factor: formFactor ?? '', ...(screen ? { screen } : {}) };
  });
  const benchmarks: Array<Record<string, string>> = allFlagValues(argv, '--benchmark').map(raw => {
    const [source, app, reference, notes] = splitFirst(raw, '|', 3);
    return { source: source ?? '', app: app ?? '', reference: reference ?? '', notes: notes ?? '' };
  });
  const bSource = firstFlagValue(argv, '--benchmark-source');
  const bApp = firstFlagValue(argv, '--benchmark-app');
  const bRef = firstFlagValue(argv, '--benchmark-ref');
  const bNotes = firstFlagValue(argv, '--benchmark-notes');
  if (bSource || bApp || bRef || bNotes) {
    benchmarks.push({ source: bSource ?? '', app: bApp ?? '', reference: bRef ?? '', notes: bNotes ?? '' });
  }
  const judges = allFlagValues(argv, '--judge').map(raw => {
    const [model, verdict, summary] = splitFirst(raw, '|', 2);
    return { model: model ?? '', verdict: verdict ?? '', summary: summary ?? '' };
  });
  const findings = allFlagValues(argv, '--defect').map(raw => {
    const parts = splitFirst(raw, '|', 5);
    const [id, severity, category, status, summary, resolution] = parts;
    return {
      id: id ?? '',
      severity: severity ?? '',
      category: category ?? '',
      status: status ?? '',
      summary: summary ?? '',
      ...(resolution ? { resolution } : {}),
    };
  });
  return { input: { screenshots, benchmarks, judges, findings }, baseDir: process.cwd() };
}
