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
  kind: 'SHA_LEAK' | 'GIT_INDEX_SHA_LEAK' | 'AUTHOR_LEAK' | 'BRANCH_LEAK' | 'TIMESTAMP_LEAK' | 'LABEL_LEAK' | 'PATH_LEAK' | 'CONDITION_DIFF_LEAK';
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

const RFC2822_OR_CTIME_TS_RE = /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+(?:\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(?:19|20)\d{2}\s+\d{2}:\d{2}:\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+(?:19|20)\d{2})(?:\s+(?:[+-]\d{4}|UTC|GMT))?\b/g;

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

function unescapeGitQuotedPath(raw: string): string {
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/[0-7]/.test(next)) {
        const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] ?? next;
        bytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
        continue;
      }
      const map: Record<string, number> = { n: 0x0a, t: 0x09, r: 0x0d, '"': 0x22, '\\': 0x5c, a: 0x07, b: 0x08, f: 0x0c, v: 0x0b };
      if (map[next] !== undefined) {
        bytes.push(map[next]);
      } else {
        for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
      }
      i++;
      continue;
    }
    for (const b of Buffer.from(inner[i], 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

function readGitQuotedToken(s: string, startIdx: number): { value: string; nextIdx: number } | null {
  let i = startIdx + 1;
  while (i < s.length) {
    if (s[i] === '\\' && i + 1 < s.length) { i += 2; continue; }
    if (s[i] === '"') return { value: unescapeGitQuotedPath(s.slice(startIdx, i + 1)), nextIdx: i + 1 };
    i++;
  }
  return null;
}

function parseGitDiffHeaderPaths(line: string): [string, string] | null {
  if (!line.startsWith('diff --git ')) return null;
  const rest = line.slice('diff --git '.length).trim();
  if (!rest) return null;

  // Case 1: first path is C-quoted ("a/...") followed by quoted or unquoted b/...
  if (rest.startsWith('"')) {
    const q1 = readGitQuotedToken(rest, 0);
    if (!q1 || !q1.value.startsWith('a/') || rest[q1.nextIdx] !== ' ') return null;
    const rem = rest.slice(q1.nextIdx + 1).trimStart();
    if (rem.startsWith('"')) {
      const q2 = readGitQuotedToken(rem, 0);
      if (!q2 || q2.nextIdx !== rem.length || !q2.value.startsWith('b/')) return null;
      return [q1.value.slice(2), q2.value.slice(2)];
    }
    if (!rem.startsWith('b/')) return null;
    return [q1.value.slice(2), rem.slice(2)];
  }

  // Case 2: first path is unquoted a/..., second path is quoted "b/..."
  const quotedSecond = rest.indexOf(' "b/');
  if (rest.startsWith('a/') && quotedSecond > 0) {
    const first = rest.slice(0, quotedSecond);
    const q2 = readGitQuotedToken(rest, quotedSecond + 1);
    if (q2 && q2.nextIdx === rest.length && q2.value.startsWith('b/')) {
      return [first.slice(2), q2.value.slice(2)];
    }
  }

  // Case 3: both paths unquoted (a/... b/...) — prefer exact symmetric midpoint for spaces or nested " b/"
  if (rest.startsWith('a/')) {
    if (rest.length % 2 === 1) {
      const mid = (rest.length - 1) / 2;
      if (rest[mid] === ' ' && rest.slice(mid + 1, mid + 3) === 'b/') {
        const p1 = rest.slice(2, mid);
        const p2 = rest.slice(mid + 3);
        if (p1 === p2) return [p1, p2];
      }
    }
    const sep = rest.indexOf(' b/');
    if (sep > 0) {
      const first = rest.slice(0, sep);
      const second = rest.slice(sep + 1);
      if (first.startsWith('a/') && second.startsWith('b/')) return [first.slice(2), second.slice(2)];
    }
  }
  return null;
}

function parseUnifiedHeaderPath(line: string, prefix: '--- ' | '+++ '): string | null {
  if (!line.startsWith(prefix)) return null;
  let rest = line.slice(prefix.length);
  const tabIdx = rest.indexOf('\t');
  if (tabIdx >= 0) rest = rest.slice(0, tabIdx);
  rest = rest.replace(/\s+\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\n]*$/, '').trim();
  if (!rest) return null;
  if (rest.startsWith('"')) {
    const q = readGitQuotedToken(rest, 0);
    if (!q || q.nextIdx !== rest.length) return null;
    rest = q.value;
  }
  if (rest === '/dev/null') return '';
  if (prefix === '--- ' && rest.startsWith('a/')) return rest.slice(2);
  if (prefix === '+++ ' && rest.startsWith('b/')) return rest.slice(2);
  return rest;
}

function stripConditionDiffSections(text: string, conditionFiles: string[]): { text: string; removed: number } {
  if (conditionFiles.length === 0) return { text, removed: 0 };
  const normTargets = conditionFiles.map((f) => normalizePosix(f).toLowerCase());
  const matchesTarget = (p: string): boolean => {
    if (!p) return false;
    const clean = normalizePosix(p).toLowerCase();
    return normTargets.some((t) => clean === t || clean.endsWith('/' + t));
  };

  const lines = text.split('\n');
  const kept: string[] = [];
  let skipping = false;
  let inGitHeader = false;
  let removed = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      const parsed = parseGitDiffHeaderPaths(line);
      inGitHeader = true;
      if (parsed && (matchesTarget(parsed[0]) || matchesTarget(parsed[1]))) {
        skipping = true;
        removed++;
        continue;
      }
      skipping = false;
    } else if (!inGitHeader && line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
      const pOld = parseUnifiedHeaderPath(line, '--- ');
      const pNew = parseUnifiedHeaderPath(lines[i + 1], '+++ ');
      if (pOld !== null && pNew !== null && (matchesTarget(pOld) || matchesTarget(pNew))) {
        skipping = true;
        removed++;
        i++;
        continue;
      }
      skipping = false;
    } else if (line.startsWith('@@ ')) {
      inGitHeader = false;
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

  text = replaceAll(text, /^commit [0-9a-f]{7,64}(?: \(.*\))?$/gim, 'commit [REDACTED_SHA]');
  text = replaceAll(text, /^From [0-9a-f]{40}(?:[0-9a-f]{24})?.*$/gim, 'From [REDACTED_SHA]');
  text = replaceAll(text, /^Merge:\s+[0-9a-f]{7,64}(?:\s+[0-9a-f]{7,64})+$/gim, 'Merge: [REDACTED_SHA]');
  text = replaceAll(text, /^index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}(\s+\d+)?$/gim, 'index [REDACTED_SHA]..[REDACTED_SHA]$1');
  text = replaceAll(text, /^(From|Author|Commit|Reply-To|Signed-off-by|Co-authored-by|Reviewed-by|Acked-by|Tested-by):\s+.*$/gim, '$1: [REDACTED_AUTHOR]');
  text = replaceAll(text, /^Message-Id:\s+.*$/gim, 'Message-Id: [REDACTED_ID]');
  text = replaceAll(text, /^(Date|AuthorDate|CommitDate):\s+.*$/gim, '$1: [REDACTED_TIMESTAMP]');
  text = replaceAll(text, /^(---|\+\+\+)\s+([^\t\n]+)\t\d{4}-\d{2}-\d{2}[^\n]*$/gm, '$1 $2');
  text = replaceAll(text, /^On branch\s+[^\n]+$/gim, 'On branch [REDACTED_BRANCH]');
  text = replaceAll(text, /^Branch:\s+[^\n]+$/gim, 'Branch: [REDACTED_BRANCH]');

  for (const rawPath of cfg.paths) {
    const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
    if (!trimmed) continue;
    const variants = [...new Set([trimmed, normalizePosix(trimmed), trimmed.replace(/\//g, '\\')])];
    for (const v of variants) {
      const escaped = escapeRegExp(v);
      text = replaceAll(text, new RegExp(`(?<![A-Za-z0-9._-])${escaped}(?=[\\/]|(?![A-Za-z0-9._-]))`, 'gi'), '[REDACTED_PATH]');
    }
  }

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

  text = replaceAll(text, /\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/gi, '[REDACTED_SHA]');
  text = replaceAll(text, /\b(commit|sha)\s*[:=]?\s*[0-9a-f]{7,64}\b/gi, '$1 [REDACTED_SHA]');
  text = replaceAll(text, /\b[0-9a-f]{7,64}\.\.[0-9a-f]{7,64}\b/gi, '[REDACTED_SHA]..[REDACTED_SHA]');
  text = replaceAll(
    text,
    /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
    '[REDACTED_TIMESTAMP]',
  );
  text = replaceAll(text, RFC2822_OR_CTIME_TS_RE, '[REDACTED_TIMESTAMP]');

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
  const configuredPaths = cfg.paths
    .map((p) => p.trim().replace(/[\\/]+$/, ''))
    .filter(Boolean)
    .flatMap((p) => [...new Set([p, normalizePosix(p)])]);
  const matchesCond = (p: string): boolean => {
    if (!p) return false;
    const clean = normalizePosix(p).toLowerCase();
    return normCondFiles.some((f) => clean === f || clean.endsWith('/' + f));
  };

  let inGitHeader = false;
  lines.forEach((line, idx) => {
    const ln = idx + 1;
    if (/\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/i.test(line)) {
      hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'SHA_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
    }
    if (/^index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}/i.test(line)) {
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
    RFC2822_OR_CTIME_TS_RE.lastIndex = 0;
    if (/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(line) || RFC2822_OR_CTIME_TS_RE.test(line)) {
      hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'TIMESTAMP_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
    }
    for (const tok of exactLabels) {
      if (new RegExp(`(?<![\\w])${escapeRegExp(tok)}(?![\\w])`, 'i').test(line)) {
        hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'LABEL_LEAK', line: ln, snippet: `unredacted token "${tok}"` });
      }
    }
    for (const cp of configuredPaths) {
      if (new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(cp)}(?=[\\/]|(?![A-Za-z0-9._-]))`, 'i').test(line)) {
        hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'PATH_LEAK', line: ln, snippet: `unredacted path "${cp}"` });
        break;
      }
    }
    if (line.startsWith('diff --git ')) {
      inGitHeader = true;
      if (normCondFiles.length > 0) {
        const parsedHdr = parseGitDiffHeaderPaths(line);
        if (!parsedHdr) {
          hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'CONDITION_DIFF_LEAK', line: ln, snippet: `unclassifiable diff header: ${line.trim().slice(0, 90)}` });
        } else if (matchesCond(parsedHdr[0]) || matchesCond(parsedHdr[1])) {
          hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'CONDITION_DIFF_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
        }
      }
    } else if (!inGitHeader && normCondFiles.length > 0 && line.startsWith('--- ') && idx + 1 < lines.length && lines[idx + 1].startsWith('+++ ')) {
      const pOld = parseUnifiedHeaderPath(line, '--- ');
      const pNew = parseUnifiedHeaderPath(lines[idx + 1], '+++ ');
      if (pOld === null || pNew === null) {
        hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'CONDITION_DIFF_LEAK', line: ln, snippet: `unclassifiable unified diff header: ${line.trim().slice(0, 90)}` });
      } else if (matchesCond(pOld) || matchesCond(pNew)) {
        hits.push({ task_id: taskId, blind_arm: blindArm, kind: 'CONDITION_DIFF_LEAK', line: ln, snippet: line.trim().slice(0, 120) });
      }
    } else if (line.startsWith('@@ ')) {
      inGitHeader = false;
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

function assertNotSymlinkLeaf(rawTarget: string, label: string): void {
  const abs = path.resolve(rawTarget);
  try {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      throw new BlindPackConfigError(`${label} "${rawTarget}" is a symbolic link; pass a fresh non-linked destination.`);
    }
  } catch (err) {
    if (err instanceof BlindPackConfigError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function assertFreshDestinations(outDirResolved: string, keyOutResolved: string): boolean {
  let removeEmptyOutDir = false;
  try {
    const lst = fs.lstatSync(outDirResolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new BlindPackConfigError(`Output path "${outDirResolved}" already exists and is not a fresh directory.`);
    }
    if (fs.readdirSync(outDirResolved).length > 0) {
      throw new BlindPackConfigError(
        `Output directory "${outDirResolved}" is non-empty; pass a fresh --out directory to avoid mixing blind generations.`,
      );
    }
    removeEmptyOutDir = true;
  } catch (err) {
    if (err instanceof BlindPackConfigError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  try {
    fs.lstatSync(keyOutResolved);
    throw new BlindPackConfigError(
      `Unblind key path "${keyOutResolved}" already exists; pass a fresh --key-out path to protect prior generations.`,
    );
  } catch (err) {
    if (err instanceof BlindPackConfigError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return removeEmptyOutDir;
}

export function buildBlindPackets(opts: BlindPackOptions): BlindPackReport {
  if (opts.pairs.length === 0) {
    throw new BlindPackConfigError('At least one A/B pair is required for blind-pack.');
  }
  assertNotSymlinkLeaf(opts.outDir, 'Output path');
  if (opts.keyOut) assertNotSymlinkLeaf(opts.keyOut, 'Unblind key path');
  const outDirResolved = resolveForContainment(opts.outDir);
  const defaultKeyPath = path.join(path.dirname(outDirResolved), `${path.basename(outDirResolved)}.unblind-key.json`);
  const keyOutResolved = resolveForContainment(opts.keyOut ?? defaultKeyPath);

  if (isPathWithin(keyOutResolved, outDirResolved)) {
    throw new BlindPackConfigError(
      `Unblind key path "${keyOutResolved}" must live strictly outside the blind packet directory "${outDirResolved}".`,
    );
  }

  const removeEmptyOutDir = assertFreshDestinations(outDirResolved, keyOutResolved);
  const seed = opts.seed && opts.seed.trim() ? opts.seed.trim() : crypto.randomBytes(16).toString('hex');
  const warnRatio = opts.verbosityWarnRatio ?? DEFAULT_VERBOSITY_WARN_RATIO;
  const seenSlugs = new Set<string>();
  const staged = opts.pairs.map((pair, idx) =>
    stageBlindPair(pair, idx, outDirResolved, seed, warnRatio, opts, seenSlugs),
  );

  // Stage the full immutable generation in a fresh sibling directory using exclusive writes (wx)
  // so existing links can never be followed and key + packets publish together atomically.
  const outParent = path.dirname(outDirResolved);
  fs.mkdirSync(outParent, { recursive: true });
  fs.mkdirSync(path.dirname(keyOutResolved), { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(outParent, '.blind-pack-stage-'));
  let keyWritten = false;
  try {
    for (const s of staged) {
      const relTaskDir = path.relative(outDirResolved, s.write.taskDir);
      const stagedTaskDir = path.join(stageDir, relTaskDir);
      fs.mkdirSync(stagedTaskDir, { recursive: true });
      fs.writeFileSync(path.join(stagedTaskDir, path.basename(s.write.armXFile)), s.write.armXText, { encoding: 'utf8', flag: 'wx' });
      fs.writeFileSync(path.join(stagedTaskDir, path.basename(s.write.armYFile)), s.write.armYText, { encoding: 'utf8', flag: 'wx' });
    }
    fs.writeFileSync(path.join(stageDir, 'blind-manifest.jsonl'), staged.map((s) => s.manifestLine).join('\n') + '\n', { encoding: 'utf8', flag: 'wx' });
    const keyFile: UnblindKeyFile = {
      version: 1,
      seed,
      out_dir: outDirResolved,
      pairs: staged.map((s) => s.keyEntry),
    };
    fs.writeFileSync(keyOutResolved, JSON.stringify(keyFile, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    keyWritten = true;
    fs.chmodSync(keyOutResolved, 0o600);
    if (removeEmptyOutDir) fs.rmdirSync(outDirResolved);
    fs.renameSync(stageDir, outDirResolved);
  } catch (err) {
    if (keyWritten) fs.rmSync(keyOutResolved, { force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
  const manifestPath = path.join(outDirResolved, 'blind-manifest.jsonl');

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
