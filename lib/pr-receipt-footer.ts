/**
 * pr-receipt-footer — opt-in single-line public PR footer rendered strictly from a
 * head-bound ship receipt (docs/pr-receipt.md).
 *
 * Enforces head binding and claim accuracy:
 * - Renders only from a valid, unblocked receipt bound to the exact head SHA.
 * - Includes the short head SHA so readers can match the line against the PR's head commit.
 * - Emits each claim ("reviewed", "second-model reviewed", "tests run") only when the
 *   underlying receipt field proves it at that head.
 * - Rewrites on carry (updating the SHA and dropping stale CI claims if the tree changed)
 *   and removes on voided, abandoned, stopped, or blocked runs.
 * - Runs every receipt and rendered line through publicReceiptLeaks and a plain-text
 *   sanitizer so internal paths, ids, tracker codes, or team jargon cannot leak.
 */
import type { ShipReceipt } from './headless-artifacts';
import { outsideVoiceProblem } from './outside-voice-record';
import { DEFAULT_TERMS } from './plain-title';
import {
  bindReceipt,
  publicReceiptLeaks,
  receiptRuns,
  recheckCarried,
  sameRun,
  validateReceipt,
  type ReceiptRun,
} from './ship-receipt';
import { readConfigKey, type StateRootEnv } from './state-root';

export const PR_RECEIPT_FOOTER_CONFIG_KEY = 'pr_receipt_footer';
export const PR_RECEIPT_FOOTER_MARKER = '<!-- gstack:pr-receipt-footer -->';
export const PR_RECEIPT_EXPLAINER_URL = 'https://github.com/garrytan/gstack/blob/main/docs/pr-receipt.md';
export const FOOTER_HEAD_LENGTH = 7;

export type FooterClaim = 'reviewed' | 'second-model reviewed' | 'tests run';

export type RenderFooterResult =
  | { ok: true; footer: string; head: string; shortHead: string; claims: FooterClaim[] }
  | { ok: false; reason: 'invalid' | 'head-mismatch' | 'blocked' | 'leaks'; detail: string; leaks?: string[] };

export interface RenderFooterOptions {
  expectedHead?: string;
  runs?: readonly ReceiptRun[];
  explainerUrl?: string;
}

export interface SyncFooterOptions {
  expectedHead: string;
  enabled: boolean;
  preserveExisting?: boolean;
  explainerUrl?: string;
}

export type FooterAction = 'appended' | 'updated' | 'removed' | 'unchanged' | 'omitted';

export interface SyncFooterResult {
  body: string;
  changed: boolean;
  action: FooterAction;
  footer: string | null;
  reason?: string;
  detail?: string;
  leaks?: string[];
}

const HEX_SHA = /^[0-9a-f]{7,64}$/i;
const CLAIMS_ORDERED = '(?:reviewed(?:, second-model reviewed)?(?:, tests run)?|second-model reviewed(?:, tests run)?|tests run)';
const FOOTER_LINE_RE = new RegExp(
  `^\\[Shipped with gstack\\]\\(https://[^\\s)]+\\) \\(\`[0-9a-f]{7,12}\`(?:: ${CLAIMS_ORDERED})?\\) <!-- gstack:pr-receipt-footer -->$`,
);
const MANAGED_FOOTER_RE = /^\[Shipped with gstack\]\(https:\/\/[^\s)]+\)[^\r\n]*<!-- gstack:pr-receipt-footer -->$/;
const BODY_SHAPE_FOOTER_RE = new RegExp(
  `^\\[Shipped with gstack\\]\\(${PR_RECEIPT_EXPLAINER_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\) \\(\`[0-9a-f]{7,12}\`(?:: [a-z][a-z0-9 -]{0,31}(?:, [a-z][a-z0-9 -]{0,31}){0,4})?\\) <!-- gstack:pr-receipt-footer -->$`,
);
const TEST_LANE_NAME = /(?:^|[-_/:.\s])(tests?|specs?|unit|integration|e2e|jest|vitest|pytest|rspec|mocha|playwright|suite|smoke)(?:$|[-_/:.\s])/i;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const CONTROL_CHARS = /[\x00-\x1f\x7f\u2028\u2029]/;
const TRACKER_CODE = /\b[A-Z]{2,6}-[1-9]\d*\b/;
const GREEN_STATUSES = new Set(['pass', 'passed', 'green', 'success', 'ok']);
const NON_GREEN_STATUSES = new Set([
  'fail', 'failed', 'failure', 'error', 'errored', 'cancelled', 'canceled',
  'timed_out', 'timeout', 'action_required', 'pending', 'running', 'queued',
  'in_progress', 'skipped', 'neutral', 'blocked', 'stale',
]);
const CAPY_BADGE_OPEN = /^<!-- capy-badge:start -->$/;
const CAPY_LINK_OPEN = /^<a href="https:\/\/capy\.ai\//;

function closesFence(fence: string, line: string): boolean {
  const ch = fence[0] === '`' ? '`' : '~';
  return new RegExp(`^ {0,3}${ch}{${fence.length},}\\s*$`).test(line);
}

/** Whether two hex SHAs match exactly or share a valid prefix of at least 7 characters. */
export function sameShaPrefix(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b || !HEX_SHA.test(a) || !HEX_SHA.test(b)) return false;
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la === lb || la.startsWith(lb) || lb.startsWith(la);
}

/** Opt-in config reader (`gstack-config set pr_receipt_footer true`). Default false; fails closed. */
export function isReceiptFooterEnabled(
  env: StateRootEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return readConfigKey('pr_receipt_footer', env, platform) === 'true';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function hasFailureCounts(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  for (const key of ['status', 'conclusion', 'verdict', 'state']) {
    const raw = v[key];
    if (typeof raw === 'string' && NON_GREEN_STATUSES.has(raw.trim().toLowerCase())) return true;
  }
  for (const key of ['fail', 'failed', 'failures', 'errors', 'pending', 'running', 'queued', 'in_progress', 'cancelled', 'canceled', 'timed_out']) {
    const raw = v[key];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return true;
  }
  for (const val of Object.values(v)) {
    if (isPlainObject(val) && hasFailureCounts(val)) return true;
  }
  return false;
}

function hasPositiveGreenSignal(v: Record<string, unknown>): boolean {
  for (const key of ['status', 'conclusion', 'verdict', 'state']) {
    const raw = v[key];
    if (typeof raw === 'string' && GREEN_STATUSES.has(raw.trim().toLowerCase())) return true;
  }
  for (const key of ['pass', 'passed']) {
    const raw = v[key];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return true;
  }
  for (const val of Object.values(v)) {
    if (isPlainObject(val) && hasPositiveGreenSignal(val)) return true;
  }
  return false;
}

function hasGreenCiObject(ci: Record<string, unknown>, receipt: ShipReceipt): boolean {
  if (Object.keys(ci).length === 0 || hasFailureCounts(ci)) return false;
  if (!hasPositiveGreenSignal(ci)) return false;
  const ciHead = typeof ci.head === 'string' ? ci.head : undefined;
  const ciTree = typeof ci.tree === 'string' ? ci.tree : undefined;
  if (ciHead !== undefined && !sameShaPrefix(ciHead, receipt.head)) return false;
  if (ciTree !== undefined && receipt.head_tree && !sameShaPrefix(ciTree, receipt.head_tree)) return false;
  if (receipt.carry) {
    const boundToHead = ciHead !== undefined && sameShaPrefix(ciHead, receipt.head);
    const boundToTree = ciTree !== undefined && !!receipt.head_tree && sameShaPrefix(ciTree, receipt.head_tree);
    if (!boundToHead && !boundToTree) return false;
  }
  return true;
}

function hasGreenCiCarried(receipt: ShipReceipt): boolean {
  if (!Array.isArray(receipt.ci_carried) || receipt.ci_carried.length === 0) return false;
  if (receipt.ci_carried.some(entry => isPlainObject(entry) && entry.exception !== undefined)) return false;
  return receipt.ci_carried.some(entry => {
    if (!entry || typeof entry.lane !== 'string' || !TEST_LANE_NAME.test(entry.lane)) return false;
    if (typeof entry.run !== 'number' || !Number.isInteger(entry.run) || entry.run <= 0) return false;
    if (typeof entry.tree !== 'string' || !HEX_SHA.test(entry.tree)) return false;
    if (receipt.head_tree) return sameShaPrefix(entry.tree, receipt.head_tree);
    return !receipt.carry;
  });
}

function hasGreenCiAtHead(receipt: ShipReceipt): boolean {
  if (receipt.base_red) return false;
  if (Array.isArray(receipt.flaky_exception) && receipt.flaky_exception.length > 0) return false;
  if (Array.isArray(receipt.ci_carried) && receipt.ci_carried.some(e => isPlainObject(e) && e.exception !== undefined)) return false;
  if (receipt.ci && hasFailureCounts(receipt.ci)) return false;
  if (receipt.gate && hasFailureCounts(receipt.gate)) return false;
  if (isPlainObject(receipt.ci) && hasGreenCiObject(receipt.ci, receipt)) return true;
  return hasGreenCiCarried(receipt);
}

function hasReviewClaim(receipt: ShipReceipt): boolean {
  if (typeof receipt.review_loop?.passes === 'number' && receipt.review_loop.passes > 0) return true;
  const pr = receipt.review_depth?.mode === 'platform' ? receipt.review_depth.platform_review : undefined;
  return !!pr && typeof pr.head === 'string' && sameShaPrefix(pr.head, receipt.head);
}

function hasSecondModelClaim(receipt: ShipReceipt): boolean {
  if (!receipt.outside_voice || receipt.outside_voice.status !== 'completed') return false;
  return outsideVoiceProblem(receipt.outside_voice) === undefined;
}

/** Claims proven by the receipt's own fields at its bound head. */
export function receiptClaims(receipt: ShipReceipt): FooterClaim[] {
  const claims: FooterClaim[] = [];
  if (hasReviewClaim(receipt)) claims.push('reviewed');
  if (hasSecondModelClaim(receipt)) claims.push('second-model reviewed');
  if (hasGreenCiAtHead(receipt)) claims.push('tests run');
  return claims;
}

function runMatchesReceipt(entry: ReceiptRun, receipt: ShipReceipt): boolean {
  if (receipt.run && entry.run) return sameRun(entry.run, receipt.run);
  return sameShaPrefix(entry.head, receipt.head);
}

/** Plain reason the receipt cannot carry a public footer (blocked, conditional, voided, abandoned, stopped), or null when eligible. */
export function isReceiptBlocked(receipt: ShipReceipt, runs: readonly ReceiptRun[] = []): string | null {
  if (receipt.emergency_ship) return 'receipt uses emergency-ship override';
  if (receipt.base_red) return 'receipt is paused on a failing base check (base_red)';
  if (recheckCarried(receipt)) return 'receipt was carried via a retired scoped re-check';
  const docs = (receipt as ShipReceipt & { docs?: { status?: unknown } }).docs;
  if (docs && docs.status === 'blocked') return 'documentation audit is blocked';
  if (receipt.review_targeted?.status === 'failed') return 'targeted review failed';
  if (isPlainObject(receipt.approval) && receipt.approval.status === 'blocked') return 'approval check is blocked';
  for (const entry of runs) {
    if (entry.mark === 'stop' && (runMatchesReceipt(entry, receipt) || sameShaPrefix(entry.head, receipt.head))) {
      return 'ship run stopped at review limit';
    }
    if (!runMatchesReceipt(entry, receipt)) continue;
    if (entry.status === 'voided') return 'ship run was voided';
    if (entry.mark === 'abandoned') return 'ship run was abandoned';
  }
  return null;
}

function termRegex(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`\\b${escaped}\\b`, 'i');
}

/** Public-safety leak check over both the source receipt and the rendered footer text. */
export function footerLeaks(receipt: ShipReceipt, footer: string): string[] {
  const leaks = [...publicReceiptLeaks(receipt), ...publicReceiptLeaks({ footer })];
  if (CONTROL_CHARS.test(footer)) leaks.push('footer (control character or newline)');
  const visible = footer
    .replace(PR_RECEIPT_FOOTER_MARKER, '')
    .replace(/\]\(https:\/\/[^\s)]+\)/g, ']');
  if (TRACKER_CODE.test(visible)) leaks.push('footer (tracker code)');
  for (const term of DEFAULT_TERMS) {
    if (termRegex(term).test(visible)) leaks.push(`footer (internal jargon: ${term})`);
  }
  return leaks;
}

/** Whether `line` is a canonical column-0 single-line gstack PR receipt footer. */
export function isReceiptFooterLine(line: string): boolean {
  if (/^[ \t]/.test(line) || CONTROL_CHARS.test(line)) return false;
  return FOOTER_LINE_RE.test(line.trimEnd());
}

/** Strict column-0 placement predicate for PR body shape checks: canonical explainer URL and bounded SHA/claims grammar. */
export function isValidBodyFooterLine(line: string): boolean {
  if (/^[ \t]/.test(line) || CONTROL_CHARS.test(line) || line.length > 220) return false;
  return BODY_SHAPE_FOOTER_RE.test(line.trimEnd());
}

/** Whether `line` is a marker-anchored column-0 gstack PR footer (used for cleanup/removal, never matches indented code blocks). */
export function isManagedReceiptFooterLine(line: string): boolean {
  if (/^[ \t]/.test(line) || CONTROL_CHARS.test(line)) return false;
  const trimmed = line.trimEnd();
  return isReceiptFooterLine(trimmed) || MANAGED_FOOTER_RE.test(trimmed);
}

/** Render the opt-in single-line public footer strictly from a head-bound, unblocked, leak-free receipt. */
export function renderReceiptFooter(receipt: ShipReceipt, opts: RenderFooterOptions = {}): RenderFooterResult {
  if (!isPlainObject(receipt)) {
    return { ok: false, reason: 'invalid', detail: 'receipt must be an object' };
  }
  const cleanReceipt = Object.fromEntries(
    Object.entries(receipt).filter(([, v]) => v !== undefined),
  ) as unknown as ShipReceipt;
  const errors = validateReceipt(cleanReceipt);
  if (errors.length > 0) {
    return { ok: false, reason: 'invalid', detail: `${errors[0]!.message} at ${errors[0]!.path}` };
  }
  if (!HEX_SHA.test(cleanReceipt.head)) {
    return { ok: false, reason: 'invalid', detail: 'receipt head is not a valid hex commit SHA' };
  }
  if (opts.expectedHead !== undefined) {
    if (!HEX_SHA.test(opts.expectedHead)) {
      return { ok: false, reason: 'head-mismatch', detail: 'expected head is not a valid hex commit SHA' };
    }
    const want = opts.expectedHead.toLowerCase();
    const got = cleanReceipt.head.toLowerCase();
    const matches = want === got || (got.length >= 12 && want.startsWith(got));
    if (!matches) {
      return {
        ok: false,
        reason: 'head-mismatch',
        detail: `receipt head ${got.slice(0, 12)} does not match ${want.slice(0, 12)}`,
      };
    }
  }
  const blocked = isReceiptBlocked(cleanReceipt, opts.runs ?? []);
  if (blocked) return { ok: false, reason: 'blocked', detail: blocked };

  const url = opts.explainerUrl ?? PR_RECEIPT_EXPLAINER_URL;
  if (!/^https:\/\/[^\s)]+$/.test(url)) {
    return { ok: false, reason: 'invalid', detail: 'explainer URL must be an https URL without whitespace' };
  }

  const shortHead = cleanReceipt.head.slice(0, FOOTER_HEAD_LENGTH).toLowerCase();
  const claims = receiptClaims(cleanReceipt);
  const summary = claims.length > 0 ? `\`${shortHead}\`: ${claims.join(', ')}` : `\`${shortHead}\``;
  const footer = `[Shipped with gstack](${url}) (${summary}) ${PR_RECEIPT_FOOTER_MARKER}`;

  const leaks = footerLeaks(cleanReceipt, footer);
  if (leaks.length > 0) {
    return { ok: false, reason: 'leaks', detail: leaks.join(', '), leaks };
  }
  if (!isReceiptFooterLine(footer)) {
    return { ok: false, reason: 'invalid', detail: 'rendered footer failed format invariant' };
  }
  return { ok: true, footer, head: cleanReceipt.head, shortHead, claims };
}

/** Bind the receipt in `body` to `expectedHead` and render its public footer (never emits without a bound receipt). */
export function renderFooterFromBody(
  body: string,
  expectedHead: string,
  opts: { pr?: string; explainerUrl?: string } = {},
): RenderFooterResult {
  const bound = bindReceipt(body, opts.pr, [expectedHead], { conditional: false });
  if (!bound.ok) {
    const reason = bound.code === 'QUEUE_RECEIPT_CONDITIONAL' ? 'blocked'
      : bound.code === 'QUEUE_RECEIPT_STALE' ? 'head-mismatch'
        : 'invalid';
    return { ok: false, reason, detail: bound.message };
  }
  return renderReceiptFooter(bound.receipt, {
    expectedHead,
    runs: receiptRuns(body),
    explainerUrl: opts.explainerUrl,
  });
}

function footerLineIndexes(lines: readonly string[]): number[] {
  const hits: number[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const bare = lines[i]!.replace(/\r?\n$/, '');
    if (fence !== null) {
      if (closesFence(fence, bare)) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(bare);
    if (open) { fence = open[1]!; continue; }
    if (isManagedReceiptFooterLine(bare)) hits.push(i);
  }
  return hits;
}

/** Return the last managed footer line outside code fences in `body`, or null if absent. */
export function extractReceiptFooter(body: string): string | null {
  const lines = body.split(/(?<=\n)/);
  const hits = footerLineIndexes(lines);
  if (hits.length === 0) return null;
  return lines[hits.at(-1)!]!.replace(/\r?\n$/, '').trim();
}

/** Whether `body` carries a managed receipt footer outside code fences. */
export function hasReceiptFooter(body: string): boolean {
  return extractReceiptFooter(body) !== null;
}

/** Remove every managed receipt footer line outside code fences, preserving all other bytes cleanly. */
export function removeReceiptFooter(body: string): string {
  const lines = body.split(/(?<=\n)/);
  const hits = new Set(footerLineIndexes(lines));
  if (hits.size === 0) return body;
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (hits.has(i)) {
      if (kept.length > 0 && kept.at(-1)!.trim() === '' && (i + 1 >= lines.length || lines[i + 1]!.trim() === '')) {
        kept.pop();
      }
      continue;
    }
    kept.push(lines[i]!);
  }
  const joined = kept.join('').replace(/\n{3,}$/, '\n').replace(/^\n+/, body.startsWith('\n') ? '\n' : '');
  return joined.trim() === '' ? '' : joined.endsWith('\n') ? joined : `${joined}\n`;
}

function trailingBadgeStart(lines: readonly string[]): number {
  let end = lines.length - 1;
  while (end >= 0 && lines[end]!.trim() === '') end--;
  if (end < 0) return -1;
  const last = lines[end]!.trim();
  if (/^<a href="https:\/\/capy\.ai\/[\s\S]*?<\/a>$/.test(last)) return end;
  if (last === '<!-- capy-badge:end -->') {
    for (let i = end - 1; i >= 0; i--) {
      if (CAPY_BADGE_OPEN.test(lines[i]!.trim())) return i;
    }
  }
  if (last === '</a>') {
    for (let i = end - 1; i >= 0; i--) {
      if (CAPY_LINK_OPEN.test(lines[i]!.trim())) return i;
    }
  }
  return -1;
}

/** Place or replace the single-line receipt footer at the end of `body` (above any trailing Capy badge). */
export function placeReceiptFooter(body: string, footer: string): string {
  const clean = removeReceiptFooter(body);
  if (!clean.trim()) return `${footer}\n`;
  const lines = clean.split(/(?<=\n)/);
  const badgeAt = trailingBadgeStart(lines);
  if (badgeAt >= 0) {
    const before = lines.slice(0, badgeAt).join('').replace(/\s+$/, '');
    const badge = lines.slice(badgeAt).join('').replace(/^\s+/, '');
    return `${before ? `${before}\n\n` : ''}${footer}\n\n${badge.endsWith('\n') ? badge : `${badge}\n`}`;
  }
  return `${clean.replace(/\s+$/, '')}\n\n${footer}\n`;
}

/**
 * Reconcile `body`'s public footer with `receipt` at `opts.expectedHead`.
 * Appends/updates when opted in (or preserving an existing footer on carry), and removes
 * whenever the receipt is missing, unbound, blocked, voided, abandoned, or leaks.
 */
export function syncReceiptFooter(
  body: string,
  receipt: ShipReceipt | undefined,
  opts: SyncFooterOptions,
): SyncFooterResult {
  const existing = extractReceiptFooter(body);
  if (!opts.enabled && existing === null) {
    return { body, changed: false, action: 'omitted', footer: null, reason: 'disabled' };
  }
  const rendered: RenderFooterResult = receipt
    ? renderReceiptFooter(receipt, {
        expectedHead: opts.expectedHead,
        runs: receiptRuns(body),
        explainerUrl: opts.explainerUrl,
      })
    : { ok: false, reason: 'invalid', detail: 'no ship receipt in body' };

  if (!rendered.ok) {
    if (existing !== null) {
      const next = removeReceiptFooter(body);
      return {
        body: next,
        changed: next !== body,
        action: 'removed',
        footer: null,
        reason: rendered.reason,
        detail: rendered.detail,
        leaks: rendered.leaks,
      };
    }
    return {
      body,
      changed: false,
      action: 'omitted',
      footer: null,
      reason: rendered.reason,
      detail: rendered.detail,
      leaks: rendered.leaks,
    };
  }

  if (opts.enabled || opts.preserveExisting) {
    const next = placeReceiptFooter(body, rendered.footer);
    if (existing === rendered.footer && next === body) {
      return { body, changed: false, action: 'unchanged', footer: rendered.footer };
    }
    return {
      body: next,
      changed: next !== body,
      action: existing !== null ? 'updated' : 'appended',
      footer: rendered.footer,
    };
  }

  if (existing === rendered.footer) {
    return { body, changed: false, action: 'unchanged', footer: rendered.footer };
  }
  const next = removeReceiptFooter(body);
  return {
    body: next,
    changed: next !== body,
    action: 'removed',
    footer: null,
    reason: 'stale-disabled',
    detail: 'removed stale footer while pr_receipt_footer is disabled',
  };
}
