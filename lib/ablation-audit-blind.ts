/**
 * Deterministic blind A/B diff & output packet builder with residual leakage
 * verification and verbosity-bias telemetry.
 *
 * Pure Node/Bun builtins only (zero third-party dependencies).
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPathWithin, normalizePosix } from './ablation-audit-transcripts';

export const TOKEN_DIVISOR = 3.9;
export const DEFAULT_VERBOSITY_WARN_RATIO = 1.25;

export class BlindPackConfigError extends Error {
  readonly code = 'BLIND_PACK_CONFIG_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'BlindPackConfigError';
  }
}

export interface ArmArtifactInput {
  label: string;
  path: string;
}

export interface BlindPairInput {
  task_id: string;
  arm_a: ArmArtifactInput;
  arm_b: ArmArtifactInput;
}

export interface BlindPackOptions {
  pairs: BlindPairInput[];
  outDir: string;
  keyOut?: string;
  seed?: string;
  stripBranches?: string[];
  stripPaths?: string[];
  stripTerms?: string[];
  stripConditionFiles?: string[];
  verbosityWarnRatio?: number;
}

export interface BlindLeakHit {
  task_id: string;
  blind_arm: 'Arm X' | 'Arm Y';
  kind: 'SHA_LEAK' | 'GIT_INDEX_SHA_LEAK' | 'AUTHOR_LEAK' | 'BRANCH_LEAK' | 'TIMESTAMP_LEAK' | 'LABEL_LEAK' | 'CONDITION_DIFF_LEAK';
  line: number;
  snippet: string;
}

export interface ArmSizeStats {
  bytes: number;
  lines: number;
  tokens_est: number;
}

export interface VerbosityTelemetry {
  arm_x: ArmSizeStats;
  arm_y: ArmSizeStats;
  delta: {
    bytes: number;
    abs_bytes: number;
    lines: number;
    abs_lines: number;
    tokens_est: number;
    abs_tokens_est: number;
    byte_ratio: number | null;
    pct_bytes: number | null;
  };
  longer_blind_arm: 'Arm X' | 'Arm Y' | 'tie';
  verbosity_skew_warning: boolean;
}

export interface BlindPairResult {
  task_id: string;
  arm_x_file: string;
  arm_y_file: string;
  order_swap_pairs: [['Arm X', 'Arm Y'], ['Arm Y', 'Arm X']];
  verbosity: VerbosityTelemetry;
  redactions_applied: number;
  residual_leaks: BlindLeakHit[];
}

export interface UnblindKeyEntry {
  task_id: string;
  arm_x_label: string;
  arm_y_label: string;
  arm_x_source_sha256: string;
  arm_y_source_sha256: string;
  arm_x_bytes: number;
  arm_y_bytes: number;
  longer_label: string | 'tie';
}

export interface UnblindKeyFile {
  version: 1;
  seed: string;
  out_dir: string;
  pairs: UnblindKeyEntry[];
}

export interface BlindPackReport {
  verdict: 'BLIND_PACK_CLEAN' | 'BLIND_PACK_LEAK_DETECTED';
  out_dir: string;
  manifest_path: string;
  key_path: string;
  pairs_packed: number;
  verbosity_skew_warnings: number;
  residual_leaks_total: number;
  pairs: BlindPairResult[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveForContainment(target: string): string {
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(resolveForContainment(parent), path.basename(abs));
  }
}

export function estimateTokens(bytes: number): number {
  if (bytes <= 0) return 0;
  return Math.round(bytes / TOKEN_DIVISOR);
}

function measureTextStats(text: string): ArmSizeStats {
  const bytes = Buffer.byteLength(text, 'utf8');
  const lines = text.length === 0 ? 0 : text.split('\n').length;
  return { bytes, lines, tokens_est: estimateTokens(bytes) };
}

export function computeVerbosityTelemetry(
  armXText: string,
  armYText: string,
  warnRatio: number = DEFAULT_VERBOSITY_WARN_RATIO,
): VerbosityTelemetry {
  const armX = measureTextStats(armXText);
  const armY = measureTextStats(armYText);
  const diffBytes = armY.bytes - armX.bytes;
  const diffLines = armY.lines - armX.lines;
  const diffTokens = armY.tokens_est - armX.tokens_est;
  const minBytes = Math.min(armX.bytes, armY.bytes);
  const maxBytes = Math.max(armX.bytes, armY.bytes);
  const byteRatio = minBytes > 0 ? Number((maxBytes / minBytes).toFixed(4)) : null;
  const pctBytes = minBytes > 0 ? Number((((maxBytes - minBytes) / minBytes) * 100).toFixed(2)) : null;
  const longer: 'Arm X' | 'Arm Y' | 'tie' = armX.bytes > armY.bytes
    ? 'Arm X'
    : (armY.bytes > armX.bytes ? 'Arm Y' : 'tie');
  const skewWarning = (byteRatio !== null && byteRatio >= warnRatio)
    || (minBytes === 0 && maxBytes > 0);
  return {
    arm_x: armX,
    arm_y: armY,
    delta: {
      bytes: diffBytes,
      abs_bytes: Math.abs(diffBytes),
      lines: diffLines,
      abs_lines: Math.abs(diffLines),
      tokens_est: diffTokens,
      abs_tokens_est: Math.abs(diffTokens),
      byte_ratio: byteRatio,
      pct_bytes: pctBytes,
    },
    longer_blind_arm: longer,
    verbosity_skew_warning: skewWarning,
  };
}

function stripConditionDiffSections(text: string, conditionFiles: string[]): { text: string; removed: number } {
  if (conditionFiles.length === 0) return { text, removed: 0 };
  const normTargets = conditionFiles.map((f) => normalizePosix(f).toLowerCase());
  const matchesTarget = (p: string): boolean => {
    const clean = normalizePosix(p).replace(/^[ab]\//, '').toLowerCase();
    return normTargets.some((t) => clean === t || clean.endsWith('/' + t));
  };

  const lines = text.split('\n');
  const kept: string[] = [];
  let skipping = false;
  let removed = 0;

  for (const line of lines) {
    const header = /^diff --git\s+a\/(\S+)\s+b\/(\S+)/.exec(line);
    if (header) {
      if (matchesTarget(header[1]) || matchesTarget(header[2])) {
        skipping = true;
        removed++;
        continue;
      }
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  return { text: kept.join('\n'), removed };
}

export interface StripIdentifiersConfig {
  labels: string[];
  branches: string[];
  paths: string[];
  terms: string[];
  conditionFiles: string[];
}

export function stripBlindingIdentifiers(raw: string, cfg: StripIdentifiersConfig): { text: string; redactions: number } {
  let redactions = 0;
  const replaceAll = (input: string, re: RegExp, replacement: string): string =>
    input.replace(re, (...args) => {
      redactions++;
      if (replacement.includes('$1') && typeof args[1] === 'string') {
        let out = replacement.replace('$1', args[1]);
        if (replacement.includes('$2') && typeof args[2] === 'string') out = out.replace('$2', args[2]);
        return out;
      }
      return replacement;
    });

  const diffStripped = stripConditionDiffSections(raw.replace(/\r\n/g, '\n'), cfg.conditionFiles);
  let text = diffStripped.text;
  redactions += diffStripped.removed;

  text = replaceAll(text, /^commit [0-9a-f]{7,40}(?: \(.*\))?$/gim, 'commit [REDACTED_SHA]');
  text = replaceAll(text, /^From [0-9a-f]{40}.*$/gim, 'From [REDACTED_SHA]');
  text = replaceAll(text, /^Merge:\s+[0-9a-f]{7,40}(?:\s+[0-9a-f]{7,40})+$/gim, 'Merge: [REDACTED_SHA]');
  text = replaceAll(text, /^index [0-9a-f]{7,40}\.\.[0-9a-f]{7,40}(\s+\d+)?$/gim, 'index [REDACTED_SHA]..[REDACTED_SHA]$1');
  text = replaceAll(text, /^(From|Author|Commit|Reply-To|Signed-off-by|Co-authored-by|Reviewed-by|Acked-by|Tested-by):\s+.*$/gim, '$1: [REDACTED_AUTHOR]');
  text = replaceAll(text, /^Message-Id:\s+.*$/gim, 'Message-Id: [REDACTED_ID]');
  text = replaceAll(text, /^(Date|AuthorDate|CommitDate):\s+.*$/gim, '$1: [REDACTED_TIMESTAMP]');
  text = replaceAll(text, /^(---|\+\+\+)\s+([^\t\n]+)\t\d{4}-\d{2}-\d{2}[^\n]*$/gm, '$1 $2');
  text = replaceAll(text, /^On branch\s+[^\n]+$/gim, 'On branch [REDACTED_BRANCH]');
  text = replaceAll(text, /^Branch:\s+[^\n]+$/gim, 'Branch: [REDACTED_BRANCH]');

  const pathTokens = [
    ...cfg.paths,
    ...cfg.branches,
    ...cfg.labels.filter((l) => l.length >= 2),
  ].filter(Boolean);
  for (const pt of pathTokens) {
    const normPt = normalizePosix(pt).replace(/^\/+|\/+$/g, '');
    if (!normPt) continue;
    const escaped = escapeRegExp(normPt);
    const absPathRe = new RegExp(`(?:[A-Za-z]:)?(?:[\\/][^\\s'"<>|(){}[\\]]*?)?[\\/]${escaped}(?=[\\/])`, 'gi');
    text = replaceAll(text, absPathRe, '[REDACTED_PATH]');
    const relPathRe = new RegExp(`(?<![\\w.-])${escaped}(?=[\\/])`, 'gi');
    text = replaceAll(text, relPathRe, '[REDACTED_PATH]');
  }

  text = replaceAll(
    text,
    /(?:[A-Za-z]:)?(?:[\\/][^\s'"<>|(){}[\]]*?)?[\\/](?:worktrees?|runs?|replicates?|conditions?|arms?)[\\/](?:(?:arm|condition)[-_]?[a-z0-9]+|full|minimal|baseline|control|treatment|domain[-_]?only|no[-_]?prose)(?=[\\/])/gi,
    '[REDACTED_PATH]',
  );
  text = replaceAll(
    text,
    /(?<![\w.-])(?:arm|condition)[-_](?:[a-c]|full|minimal|baseline|control|treatment|domain[-_]?only|no[-_]?prose)(?=[\\/])/gi,
    '[REDACTED_PATH]',
  );

  text = replaceAll(text, /refs\/(?:heads|remotes)\/[^\s'",)\]]+/gi, '[REDACTED_REF]');
  text = replaceAll(text, /HEAD\s*->\s*[^\s,)]+/g, 'HEAD -> [REDACTED_BRANCH]');
  text = replaceAll(text, /Merge(?:\s+remote-tracking)?\s+branch\s+'[^']+'/gi, "Merge branch '[REDACTED_BRANCH]'");
  for (const br of cfg.branches) {
    if (!br.trim()) continue;
    const brRe = new RegExp(`(?<![\\w/.-])${escapeRegExp(br.trim())}(?![\\w/.-])`, 'gi');
    text = replaceAll(text, brRe, '[REDACTED_BRANCH]');
  }

  text = replaceAll(text, /\b[0-9a-f]{40}\b/gi, '[REDACTED_SHA]');
  text = replaceAll(text, /\b(commit|sha)\s*[:=]?\s*[0-9a-f]{7,40}\b/gi, '$1 [REDACTED_SHA]');
  text = replaceAll(text, /\b[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}\b/gi, '[REDACTED_SHA]..[REDACTED_SHA]');
  text = replaceAll(
    text,
    /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
    '[REDACTED_TIMESTAMP]',
  );
  text = replaceAll(
    text,
    /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+(?:\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2})\s+\d{2}:\d{2}:\d{2}\s+(?:19|20)\d{2}(?:\s+[+-]\d{4})?\b/g,
    '[REDACTED_TIMESTAMP]',
  );

  for (const lbl of cfg.labels) {
    const clean = lbl.trim();
    if (!clean) continue;
    if (clean.length === 1) {
      const e = escapeRegExp(clean);
      text = replaceAll(text, new RegExp(`\\b(?:arm|condition)[\\s_:=#-]+${e}\\b`, 'gi'), '[REDACTED_ARM]');
      text = replaceAll(text, new RegExp(`\\[${e}\\]`, 'g'), '[REDACTED_ARM]');
    } else {
      text = replaceAll(text, new RegExp(`(?<![\\w])${escapeRegExp(clean)}(?![\\w])`, 'gi'), '[REDACTED_ARM]');
    }
  }
  for (const term of cfg.terms) {
    const clean = term.trim();
    if (!clean) continue;
    text = replaceAll(text, new RegExp(`(?<![\\w])${escapeRegExp(clean)}(?![\\w])`, 'gi'), '[REDACTED_TERM]');
  }

  text = replaceAll(
    text,
    /\b(?:condition[\s_-]+(?:[a-c]|full|minimal|baseline|control|treatment|domain[-_]?only|no[-_]?prose)|arm[\s_-]+(?:[a-c]|full|minimal|baseline|control|treatment|domain[-_]?only|no[-_]?prose))\b/gi,
    '[REDACTED_ARM]',
  );

  return { text, redactions };
}

export function scanBlindPacketLeaks(
  taskId: string,
  blindArm: 'Arm X' | 'Arm Y',
  text: string,
  cfg: StripIdentifiersConfig,
): BlindLeakHit[] {
  const hits: BlindLeakHit[] = [];
  const lines = text.split('\n');
  const normCondFiles = cfg.conditionFiles.map((f) => normalizePosix(f).toLowerCase());
  const exactLabels = [
    ...cfg.labels.filter((l) => l.trim().length >= 2).map((l) => l.trim()),
    ...cfg.branches.map((b) => b.trim()),
    ...cfg.terms.map((t) => t.trim()),
  ].filter(Boolean);

  lines.forEach((line, idx) => {
    const ln = idx + 1;
    if (/\b[0-9a-f]{40}\b/i.test(line)) {
      hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'SHA_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
    }
    if (/^index [0-9a-f]{7,40}\.\.[0-9a-f]{7,40}/i.test(line)) {
      hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'GIT_INDEX_SHA_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
    }
    if (/^(?:From|Author|Commit|Reply-To):\s+/i.test(line) && !line.includes('[REDACTED_AUTHOR]')) {
      hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'AUTHOR_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
    }
    if (
      /refs\/(?:heads|remotes)\//i.test(line)
      || (/^On branch\s+/i.test(line) && !line.includes('[REDACTED_BRANCH]'))
    ) {
      hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'BRANCH_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
    }
    if (/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(line)) {
      hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'TIMESTAMP_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
    }
    for (const tok of exactLabels) {
      if (new RegExp(`(?<![\\w])${escapeRegExp(tok)}(?![\\w])`, 'i').test(line)) {
        hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'LABEL_LEAK', line: ln, snippet: `unredacted token "${tok}"` });
      }
    }
    const diffHdr = /^diff --git\s+a\/(\S+)\s+b\/(\S+)/.exec(line);
    if (diffHdr && normCondFiles.length > 0) {
      const a = normalizePosix(diffHdr[1]).toLowerCase();
      const b = normalizePosix(diffHdr[2]).toLowerCase();
      if (normCondFiles.some((f) => a === f || b === f || a.endsWith('/' + f) || b.endsWith('/' + f))) {
        hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'CONDITION_DIFF_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
      }
    }
  });
  return hits;
}

function deterministicShouldSwap(seed: string, taskId: string): boolean {
  const digest = crypto.createHash('sha256').update(`${seed}:${taskId}`).digest();
  return (digest[0] & 1) === 1;
}

function safePacketExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.diff' || ext === '.patch' || ext === '.md' || ext === '.txt' || ext === '.json') return ext;
  return '.txt';
}

function safeTaskSlug(taskId: string, fallbackIndex: number): string {
  const slug = taskId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
  if (!slug || slug === '.' || slug === '..') {
    return `task-${String(fallbackIndex + 1).padStart(2, '0')}`;
  }
  return slug;
}

interface StagedBlindPair {
  write: { taskDir: string; armXFile: string; armYFile: string; armXText: string; armYText: string };
  manifestLine: string;
  result: BlindPairResult;
  keyEntry: UnblindKeyEntry;
}

function stageBlindPair(
  pair: BlindPairInput,
  idx: number,
  outDirResolved: string,
  seed: string,
  warnRatio: number,
  opts: BlindPackOptions,
  seenSlugs: Set<string>,
): StagedBlindPair {
  if (!pair || typeof pair.task_id !== 'string' || !pair.task_id.trim()) {
    throw new BlindPackConfigError(`Pair #${idx + 1} is missing a non-empty "task_id".`);
  }
  if (!pair.arm_a?.path || !pair.arm_b?.path || !pair.arm_a?.label || !pair.arm_b?.label) {
    throw new BlindPackConfigError(`Pair "${pair.task_id}" must provide label and path for both arm_a and arm_b.`);
  }
  const slug = safeTaskSlug(pair.task_id, idx);
  if (seenSlugs.has(slug)) {
    throw new BlindPackConfigError(`Duplicate blind-pack task slug "${slug}" for task "${pair.task_id}".`);
  }
  seenSlugs.add(slug);

  const taskDir = path.resolve(outDirResolved, slug);
  if (!isPathWithin(taskDir, outDirResolved) || taskDir === outDirResolved) {
    throw new BlindPackConfigError(`Resolved packet directory for task "${pair.task_id}" escapes output directory.`);
  }

  const rawA = fs.readFileSync(path.resolve(pair.arm_a.path), 'utf8');
  const rawB = fs.readFileSync(path.resolve(pair.arm_b.path), 'utf8');
  const stripCfg: StripIdentifiersConfig = {
    labels: [pair.arm_a.label, pair.arm_b.label],
    branches: opts.stripBranches ?? [],
    paths: opts.stripPaths ?? [],
    terms: opts.stripTerms ?? [],
    conditionFiles: opts.stripConditionFiles ?? [],
  };
  const strippedA = stripBlindingIdentifiers(rawA, stripCfg);
  const strippedB = stripBlindingIdentifiers(rawB, stripCfg);
  const swap = deterministicShouldSwap(seed, pair.task_id);

  const armX = swap
    ? { label: pair.arm_b.label, raw: rawB, text: strippedB.text, ext: safePacketExt(pair.arm_b.path) }
    : { label: pair.arm_a.label, raw: rawA, text: strippedA.text, ext: safePacketExt(pair.arm_a.path) };
  const armY = swap
    ? { label: pair.arm_a.label, raw: rawA, text: strippedA.text, ext: safePacketExt(pair.arm_a.path) }
    : { label: pair.arm_b.label, raw: rawB, text: strippedB.text, ext: safePacketExt(pair.arm_b.path) };

  const ext = armX.ext === armY.ext ? armX.ext : '.txt';
  const armXFile = path.join(taskDir, `arm-x${ext}`);
  const armYFile = path.join(taskDir, `arm-y${ext}`);
  const verbosity = computeVerbosityTelemetry(armX.text, armY.text, warnRatio);
  const leaks = [
    ...scanBlindPacketLeaks(pair.task_id, 'Arm X', armX.text, stripCfg),
    ...scanBlindPacketLeaks(pair.task_id, 'Arm Y', armY.text, stripCfg),
  ];

  const relX = normalizePosix(path.relative(outDirResolved, armXFile));
  const relY = normalizePosix(path.relative(outDirResolved, armYFile));
  const orderSwapPairs: [['Arm X', 'Arm Y'], ['Arm Y', 'Arm X']] = [['Arm X', 'Arm Y'], ['Arm Y', 'Arm X']];

  return {
    write: { taskDir, armXFile, armYFile, armXText: armX.text, armYText: armY.text },
    manifestLine: JSON.stringify({
      task_id: pair.task_id,
      arm_x_file: relX,
      arm_y_file: relY,
      order_swap_pairs: orderSwapPairs,
      verbosity,
      residual_leaks_count: leaks.length,
    }),
    result: {
      task_id: pair.task_id,
      arm_x_file: armXFile,
      arm_y_file: armYFile,
      order_swap_pairs: orderSwapPairs,
      verbosity,
      redactions_applied: strippedA.redactions + strippedB.redactions,
      residual_leaks: leaks,
    },
    keyEntry: {
      task_id: pair.task_id,
      arm_x_label: armX.label,
      arm_y_label: armY.label,
      arm_x_source_sha256: crypto.createHash('sha256').update(armX.raw).digest('hex'),
      arm_y_source_sha256: crypto.createHash('sha256').update(armY.raw).digest('hex'),
      arm_x_bytes: verbosity.arm_x.bytes,
      arm_y_bytes: verbosity.arm_y.bytes,
      longer_label: verbosity.longer_blind_arm === 'Arm X'
        ? armX.label
        : (verbosity.longer_blind_arm === 'Arm Y' ? armY.label : 'tie'),
    },
  };
}

function writeAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function buildBlindPackets(opts: BlindPackOptions): BlindPackReport {
  if (opts.pairs.length === 0) {
    throw new BlindPackConfigError('At least one A/B pair is required for blind-pack.');
  }
  const outDirResolved = resolveForContainment(opts.outDir);
  const defaultKeyPath = path.join(path.dirname(outDirResolved), `${path.basename(outDirResolved)}.unblind-key.json`);
  const keyOutResolved = resolveForContainment(opts.keyOut ?? defaultKeyPath);

  if (isPathWithin(keyOutResolved, outDirResolved)) {
    throw new BlindPackConfigError(
      `Unblind key path "${keyOutResolved}" must live strictly outside the blind packet directory "${outDirResolved}".`,
    );
  }

  const seed = opts.seed && opts.seed.trim() ? opts.seed.trim() : crypto.randomBytes(16).toString('hex');
  const warnRatio = opts.verbosityWarnRatio ?? DEFAULT_VERBOSITY_WARN_RATIO;
  const seenSlugs = new Set<string>();
  const staged = opts.pairs.map((pair, idx) =>
    stageBlindPair(pair, idx, outDirResolved, seed, warnRatio, opts, seenSlugs),
  );

  fs.mkdirSync(outDirResolved, { recursive: true });
  fs.mkdirSync(path.dirname(keyOutResolved), { recursive: true });
  for (const s of staged) {
    fs.mkdirSync(s.write.taskDir, { recursive: true });
    fs.writeFileSync(s.write.armXFile, s.write.armXText, 'utf8');
    fs.writeFileSync(s.write.armYFile, s.write.armYText, 'utf8');
  }

  const manifestPath = path.join(outDirResolved, 'blind-manifest.jsonl');
  writeAtomic(manifestPath, staged.map((s) => s.manifestLine).join('\n') + '\n');
  const keyFile: UnblindKeyFile = {
    version: 1,
    seed,
    out_dir: outDirResolved,
    pairs: staged.map((s) => s.keyEntry),
  };
  writeAtomic(keyOutResolved, JSON.stringify(keyFile, null, 2) + '\n');

  const pairResults = staged.map((s) => s.result);
  const totalLeaks = pairResults.reduce((sum, p) => sum + p.residual_leaks.length, 0);
  const skewWarnings = pairResults.filter((p) => p.verbosity.verbosity_skew_warning).length;
  return {
    verdict: totalLeaks > 0 ? 'BLIND_PACK_LEAK_DETECTED' : 'BLIND_PACK_CLEAN',
    out_dir: outDirResolved,
    manifest_path: manifestPath,
    key_path: keyOutResolved,
    pairs_packed: pairResults.length,
    verbosity_skew_warnings: skewWarnings,
    residual_leaks_total: totalLeaks,
    pairs: pairResults,
  };
}
