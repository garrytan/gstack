/**
 * Narrow built-in allowlist for explicitly marked synthetic test-canary values
 * strictly inside test fixture paths (`test/**`).
 *
 * Security invariants (fail closed on every deviation):
 * - Only non-binary, positioned MEDIUM secret findings from generic assignment
 *   or bearer-header rules (`env.kv*`, `auth.bearer`) are eligible; HIGH
 *   findings, provider-format keys, structured credentials, `env.value`, and
 *   `engine.*` findings are never allowlisted here.
 * - The file path must live strictly under `test/` with no traversal segments,
 *   backslashes, NUL bytes, or symlinks on disk.
 * - The scanned line must be unchanged under `normalizeWithMap` (no zero-width
 *   characters, HTML quote entities, or NFKC spoofing characters).
 * - The entire extracted value at the finding column must carry an explicit
 *   synthetic/test/fixture canary prefix followed by a short, low-entropy
 *   identifier suffix, and the remainder of the line after the token (and its
 *   closing quote) may contain only benign container/statement terminators.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeWithMap } from '../redact-engine';
import { displayPath, PATTERN_WINDOW } from './allowlist';
import { nonAllowlistable } from './config';

export const SYNTHETIC_TEST_CANARY_FINDING_IDS = [
  'env.kv',
  'env.kv.go',
  'env.kv.js',
  'env.kv.json',
  'env.kv.rust',
  'auth.bearer',
] as const;

const ELIGIBLE_IDS = new Set<string>(SYNTHETIC_TEST_CANARY_FINDING_IDS);

const SYNTHETIC_TEST_CANARY_PREFIX =
  /^(?:synth|synthetic|test|fixture)(?:[_-](?:private|secret|test|fixture|token|key|synth|synthetic))?[_-]canary[_-]/i;

const SYNTHETIC_TEST_CANARY_SUFFIX =
  /^(?:\d{1,16}(?:[_-]\d{1,8})?|[0-9a-f]{1,12}|[a-z]{1,10}\d{0,4}|[A-Z]{1,10}\d{0,4})$/;

const BENIGN_LINE_TAIL = /^[\s,;)}\]]*$/;
const BENIGN_BEARER_TAIL = /^(?:["'`])?[\s,;)}\]]*$/;

export interface SyntheticCanaryFinding {
  id: string;
  category: string;
  severity: string;
  file: string;
  line?: number;
  col?: number;
  lineText?: string;
  fileLine?: boolean;
  binary?: boolean;
}

/** True only for a clean repo-relative path strictly inside `test/**` with no symlink components. */
export function isStrictTestFixturePath(file: string, repoRoot?: string): boolean {
  if (!file || file.includes('\0') || file.includes('\\')) return false;
  if (!file.startsWith('test/')) return false;
  const segments = file.split('/');
  if (segments.length < 2 || segments[0] !== 'test') return false;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  if (repoRoot) {
    let cur = repoRoot;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) return false;
      } catch (err: any) {
        if (err?.code === 'ENOENT') break;
        return false;
      }
    }
  }
  return true;
}

/** True only when the entire token is an explicitly marked synthetic test canary with a bounded safe suffix. */
export function isSyntheticTestCanaryToken(token: string): boolean {
  const prefix = SYNTHETIC_TEST_CANARY_PREFIX.exec(token);
  if (!prefix) return false;
  const suffix = token.slice(prefix[0].length);
  return SYNTHETIC_TEST_CANARY_SUFFIX.test(suffix);
}

/**
 * Extract the complete value token starting at 1-based `col` on `lineText`.
 * Fails closed when normalization alters `lineText`, when quotes are unclosed
 * or escaped, or when non-terminator syntax follows on the same line (blocking
 * `+` concatenation, fallback operators, raw-string tails, and trailing tokens).
 */
const isLineUnchangedUnderNormalization = (lineText: string): boolean => normalizeWithMap(lineText).normalized === lineText;

export function extractFlaggedToken(
  lineText: string,
  col: number,
  allowBearerCloseQuote = false,
  checkNormalized: (line: string) => boolean = isLineUnchangedUnderNormalization,
): string | null {
  if (!Number.isInteger(col) || col < 1 || col > lineText.length) return null;
  const idx = col - 1;
  const tail = lineText.slice(idx, idx + PATTERN_WINDOW + 1);
  if (!tail) return null;
  const prev = idx > 0 ? lineText[idx - 1] : '';
  let value: string;
  if (prev === '"' || prev === "'" || prev === '`') {
    const close = tail.indexOf(prev);
    if (close <= 0 || close > PATTERN_WINDOW || tail[close - 1] === '\\') return null;
    const restStart = idx + close + 1;
    if (lineText.length - restStart > PATTERN_WINDOW || !BENIGN_LINE_TAIL.test(lineText.slice(restStart))) return null;
    value = tail.slice(0, close);
  } else {
    const m = /^[^\s"'`]+/.exec(tail);
    if (!m || m[0].length > PATTERN_WINDOW) return null;
    const restStart = idx + m[0].length;
    if (lineText.length - restStart > PATTERN_WINDOW || !(allowBearerCloseQuote ? BENIGN_BEARER_TAIL : BENIGN_LINE_TAIL).test(lineText.slice(restStart))) return null;
    value = m[0].replace(/[,;)}\]]+$/, '');
    if (!value) return null;
  }
  if (!checkNormalized(lineText)) return null;
  return value;
}

/** True only when a single redaction finding meets every path, rule, severity, and token invariant for a synthetic test canary. */
export function isSyntheticTestCanaryFinding(
  finding: SyntheticCanaryFinding,
  repoRoot?: string,
  checkNormalized?: (line: string) => boolean,
): boolean {
  if (finding.binary) return false;
  if (nonAllowlistable(finding.id)) return false;
  if (finding.severity !== 'MEDIUM' || finding.category !== 'secret') return false;
  if (!ELIGIBLE_IDS.has(finding.id)) return false;
  if (!isStrictTestFixturePath(finding.file, repoRoot)) return false;
  if (finding.lineText === undefined || !finding.col) return false;
  const token = extractFlaggedToken(finding.lineText, finding.col, finding.id === 'auth.bearer', checkNormalized);
  return token !== null && isSyntheticTestCanaryToken(token);
}

/** Partition findings into kept findings and those allowlisted as explicit synthetic test canaries under `test/**`. */
export function filterSyntheticTestCanaries<F extends SyntheticCanaryFinding>(
  findings: readonly F[],
  repoRoot?: string,
): { kept: F[]; allowlisted: F[] } {
  const kept: F[] = [];
  const allowlisted: F[] = [];
  const normCache = new Map<string, boolean>();
  const checkNormalized = (line: string): boolean => {
    const cached = normCache.get(line);
    if (cached !== undefined) return cached;
    const ok = isLineUnchangedUnderNormalization(line);
    normCache.set(line, ok);
    return ok;
  };
  for (const f of findings) {
    if (isSyntheticTestCanaryFinding(f, repoRoot, checkNormalized)) allowlisted.push(f);
    else kept.push(f);
  }
  return { kept, allowlisted };
}

export function describeSyntheticCanaryAllowlisted(finding: SyntheticCanaryFinding): string {
  return `allowlisted ${finding.id} (${displayPath(finding.file)}, ${finding.fileLine ? 'line' : 'added line'} ${finding.line ?? '?'}) by builtin[synthetic-test-canary]: explicit synthetic test-canary marker under test/**`;
}
