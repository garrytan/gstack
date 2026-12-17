/**
 * Pass-qualified review ledger finding ids (`<pass dir>/<merged id>`, such as
 * `p1/specialist-batched#1`, `p2/outside-voice#1`, `p1/specialist/security#1`,
 * `p1/specialist-batched#1/2#1`, `fc/fix-check#1`).
 *
 * Raw merged.jsonl ids restart in every pass directory, so logging a bare id
 * without its `<pass dir>/` prefix collides across passes. A reader id starts
 * with its role, so no pass directory is named after a reader role, except
 * `fix-check`.
 */
const LEDGER_READER_ROLES = new Set([
  'specialist',
  'specialist-batched',
  'red-team',
  'cross-cutting',
  'adversarial-native',
  'outside-voice',
  'fix-check',
  'targeted',
  'audit',
]);

const PASS_DIR_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Row kinds that can hold a finding of a pass's voices ledger (`pN-voices`): Step 11's voice rows, a late defer, and the `review` row Step 9.4 writes for a queued voice finding. */
const VOICES_DIR_SKILLS = new Set(['review', 'adversarial-review', 'edge-case-audit', 'review-late-defer']);
export const holdsVoicesFindings = (skill: unknown): boolean => typeof skill === 'string' && VOICES_DIR_SKILLS.has(skill);

export interface ParsedLedgerId {
  passDir: string;
  bareId: string;
}

/**
 * Parse a pass-qualified ledger_id (`<pass dir>/<merged id>`).
 * Returns null for bare ids (`specialist-batched#1`, `outside-voice#1`,
 * `specialist/security#1`, `targeted/targeted#1`, `specialist-batched#1/2#1`)
 * and malformed values.
 */
export function parsePassQualifiedLedgerId(raw: string): ParsedLedgerId | null {
  if (!raw || /[:\s\x00-\x1f\x7f]/.test(raw)) return null;
  const slash = raw.indexOf('/');
  const hash = raw.indexOf('#');
  // The pass-directory separator must come before any '#' (so sliced bare ids
  // such as `specialist-batched#1/2#1` are recognized as bare, not qualified).
  if (slash <= 0 || slash === raw.length - 1 || (hash >= 0 && hash < slash)) return null;
  const passDir = raw.slice(0, slash);
  const bareId = raw.slice(slash + 1);
  if (!PASS_DIR_SEGMENT.test(passDir)) return null;
  if (!bareId || bareId.startsWith('/') || bareId.endsWith('/') || bareId.includes('//')) return null;
  if (bareId.split('/').some(p => !p || p === '.' || p === '..')) return null;
  const preHash = hash >= 0 ? bareId.slice(0, hash - slash - 1) : bareId;
  const preHashParts = preHash.split('/');
  if (preHashParts.some(p => !p || p === '.' || p === '..')) return null;
  // A named bare reader id begins with its role, and the name may itself be a role
  // (`specialist/security#1`, `targeted/targeted#1`, `specialist/cross-cutting#1`).
  // So a first segment that is a role is a pass directory only for `fix-check`, the
  // one directory that shares a role's name, followed by a reader's role
  // (`fix-check/fix-check#1`, `fix-check/targeted/targeted#1`).
  if (LEDGER_READER_ROLES.has(passDir) && !(passDir === 'fix-check' && LEDGER_READER_ROLES.has(preHashParts[0]!))) return null;
  return { passDir, bareId };
}

/** Whether `raw` is a syntactically well-formed bare merged.jsonl id (no whitespace, colon, traversal, or empty segments). */
export function isWellFormedBareLedgerId(raw: string): boolean {
  if (!raw || /[:\s\x00-\x1f\x7f]/.test(raw)) return false;
  if (raw.startsWith('/') || raw.endsWith('/') || raw.includes('//')) return false;
  if (raw.split('/').some(p => !p || p === '.' || p === '..')) return false;
  return parsePassQualifiedLedgerId(raw) === null;
}

/** Matches pass directories named `pN`, `pN-voices`, `pass-pN`, or `pass-pN-voices` (positive N without leading zeros). */
export const PASS_DIR_RE = /^(?:pass-)?p([1-9]\d*)(-voices)?$/;
const PASS_LIKE_DIR_RE = /^(?:(?:pass-)?p\d+|pass-\d+)(?:-voices)?$/i;

/** Parse a pass directory name (`pN`, `pN-voices`, `pass-pN`, `pass-pN-voices`), or null when not a pass directory. */
export function parsePassDir(dirName: string): { pass: number; voices: boolean } | null {
  const m = PASS_DIR_RE.exec(dirName);
  if (!m) return null;
  const pass = Number(m[1]);
  return Number.isSafeInteger(pass) && pass > 0 ? { pass, voices: Boolean(m[2]) } : null;
}

/** Whether a directory name looks like a pass directory (e.g. `p0`, `p01`, `pass-1`, `P1`, unsafe-integer pass) but fails strict `parsePassDir`. */
export const isMalformedPassDir = (dirName: string): boolean =>
  parsePassDir(dirName) === null && PASS_LIKE_DIR_RE.test(dirName);

/** Parse a positive pass number from either a number or a base-10 digit string. */
export function positivePassNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Whether a legacy row's skill and pass number match a pass-qualified ledger directory (`pN`, `pass-pN`, `pN-voices`, `pass-pN-voices`, `fc*`, `fix-check`). */
export function bareLedgerIdMatchesPassDir(passDir: string, row: { skill?: unknown; pass?: unknown }): boolean {
  if (row.skill === 'review-fix-check') return /^(?:fc\d*|fix-check)$/.test(passDir) || parsePassDir(passDir)?.voices === false;
  const rowPass = positivePassNumber(row.pass);
  if (rowPass === undefined) return false;
  const parsed = parsePassDir(passDir);
  if (!parsed || parsed.pass !== rowPass) return false;
  return !parsed.voices || holdsVoicesFindings(row.skill);
}

/**
 * Whether a review-log row finding matches an open blocker `(id, fp)` emitted by
 * `summarizeReviewLoop`, covering pass-qualified ids, id-less findings, unbound
 * legacy bare findings (`id === fp`), and bound legacy bare findings normalized to
 * `<pass dir>/<bareId>`.
 */
export function rowFindingMatchesOpenId(
  row: { skill?: unknown; pass?: unknown },
  finding: { ledger_id?: unknown; fingerprint?: unknown },
  id: string,
  fp: string,
): boolean {
  if (finding.ledger_id === id) return true;
  if (finding.ledger_id === undefined) return finding.fingerprint === fp;
  if (typeof finding.ledger_id !== 'string' || parsePassQualifiedLedgerId(finding.ledger_id)) return false;
  if (id === fp) return finding.fingerprint === fp;
  const parsed = parsePassQualifiedLedgerId(id);
  return parsed !== null
    && finding.ledger_id === parsed.bareId
    && bareLedgerIdMatchesPassDir(parsed.passDir, row)
    && (finding.fingerprint === undefined || finding.fingerprint === fp);
}
