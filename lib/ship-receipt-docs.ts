/**
 * The outcome of `/ship` Step 14.5's documentation audit (.gstack/tmp/docs-audit.json), with the owner's exception when it
 * stayed blocked, and the size caps a repository declares in its ship policy (`docs.caps`, docs/ship-policy.md#ship-receipt).
 */
import * as path from 'node:path';

export const DOCS_STATUSES = ['updated', 'current', 'blocked'] as const;
export type DocsStatus = typeof DOCS_STATUSES[number];
/** Only the owner accepts a documentation risk; the record names who, when, where and why, and the PR body repeats it word for word. */
export interface DocsException { accepted_by: string; date: string; via: string; reason: string }
export interface ReceiptDocs { status: DocsStatus; scope: string; exception?: DocsException }
export type DocsParse = { ok: true; docs: ReceiptDocs } | { ok: false; message: string };

const EXCEPTION_KEYS = ['accepted_by', 'date', 'via', 'reason'] as const;
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(v);

/** `{ status, scope, exception? }`. A blocked audit needs the owner's exception: only the owner accepts a documentation risk. */
export function parseReceiptDocs(value: unknown): DocsParse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, message: 'the audit outcome must be a JSON object { status, scope[, exception] }' };
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) if (!['status', 'scope', 'exception'].includes(key)) return { ok: false, message: `unknown key ${JSON.stringify(key)}` };
  if (!DOCS_STATUSES.includes(v.status as DocsStatus)) return { ok: false, message: `status must be one of ${DOCS_STATUSES.join(' | ')}, got ${JSON.stringify(v.status)}` };
  if (!text(v.scope)) return { ok: false, message: 'scope must be a non-empty one-line string (the docs roots the audit covered)' };
  const docs: ReceiptDocs = { status: v.status as DocsStatus, scope: v.scope.trim() };
  if (v.exception !== undefined) {
    const e = v.exception as Record<string, unknown> | null;
    if (!e || typeof e !== 'object' || Array.isArray(e)) return { ok: false, message: 'exception must be { accepted_by, date, via, reason }' };
    for (const key of Object.keys(e)) if (!(EXCEPTION_KEYS as readonly string[]).includes(key)) return { ok: false, message: `exception: unknown key ${JSON.stringify(key)}` };
    for (const key of EXCEPTION_KEYS) if (!text(e[key])) return { ok: false, message: `exception.${key} must be a non-empty one-line string` };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date as string)) return { ok: false, message: 'exception.date must be YYYY-MM-DD' };
    docs.exception = { accepted_by: (e.accepted_by as string).trim(), date: e.date as string, via: (e.via as string).trim(), reason: (e.reason as string).trim() };
  }
  if (docs.status === 'blocked' && !docs.exception) return { ok: false, message: `the documentation audit is blocked (${docs.scope}) and no owner exception is recorded; repair the audit, or record the owner's acceptance as exception: { accepted_by, date, via, reason }` };
  return { ok: true, docs };
}

/** Whether two snapshots name the same /ship run: its record's path, compared resolved, so `ship2/../ship2-record.md` is `ship2-record.md` (GST-3502). */
export const sameRun = (a: unknown, b: unknown): boolean => a === b || (typeof a === 'string' && typeof b === 'string' && path.resolve(a) === path.resolve(b));

// ---------------------------------------------------------------------------
// doc caps: `docs.caps` in .gstack/ship-policy.json
// ---------------------------------------------------------------------------
export interface DocsCap { path: string; max_bytes: number }
export interface DocsCapResult { path: string; bytes: number | null; max: number; verdict: 'ok' | 'over' }

/** Every declared cap against the candidate tree; a path the tree lacks is `over` (a cap on nothing is a policy mistake, not a pass). */
export function checkDocsCaps(caps: readonly DocsCap[], sizeOf: (rel: string) => number | null): DocsCapResult[] {
  return caps.map(cap => {
    const bytes = sizeOf(cap.path);
    return { path: cap.path, bytes, max: cap.max_bytes, verdict: bytes !== null && bytes <= cap.max_bytes ? 'ok' : 'over' };
  });
}

export function docsCapLine(r: DocsCapResult): string {
  return `DOCS_CAP: ${r.path} ${r.bytes === null ? 'absent' : r.bytes}/${r.max} ${r.verdict}`;
}
