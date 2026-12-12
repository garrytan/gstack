/**
 * Pass-qualified review ledger finding ids (`<pass dir>/<merged id>`, such as
 * `p1/specialist-batched#1`, `p2/outside-voice#1`, `p1/specialist/security#1`,
 * `p1/specialist-batched#1/2#1`, `fc/fix-check#1`).
 *
 * Raw merged.jsonl ids restart in every pass directory, so logging a bare id
 * without its `<pass dir>/` prefix collides across passes.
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
]);

const PASS_DIR_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ParsedLedgerId {
  passDir: string;
  bareId: string;
}

/**
 * Parse a pass-qualified ledger_id (`<pass dir>/<merged id>`).
 * Returns null for bare ids (`specialist-batched#1`, `outside-voice#1`,
 * `specialist/security#1`, `specialist-batched#1/2#1`) and malformed values.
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
  // Named bare reader ids (`specialist/security#1`, `outside-voice/structured#1`)
  // begin with a reader role followed by a non-role name. A pass directory that
  // shares a role name (e.g. `fix-check/fix-check#1`) is followed by a role.
  if (LEDGER_READER_ROLES.has(passDir) && !LEDGER_READER_ROLES.has(preHashParts[0]!)) return null;
  return { passDir, bareId };
}

/** Whether `raw` is a syntactically well-formed bare merged.jsonl id (no whitespace, colon, traversal, or empty segments). */
export function isWellFormedBareLedgerId(raw: string): boolean {
  if (!raw || /[:\s\x00-\x1f\x7f]/.test(raw)) return false;
  if (raw.startsWith('/') || raw.endsWith('/') || raw.includes('//')) return false;
  if (raw.split('/').some(p => !p || p === '.' || p === '..')) return false;
  return parsePassQualifiedLedgerId(raw) === null;
}
