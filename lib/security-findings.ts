/**
 * Security findings stay out of public text (GST-3076). A PR body keeps every earlier version in its edit history, and a
 * ruled, dispositioned, deferred or noted security finding is often a live exposure outside the PR's own change, so its
 * location and reason never go into a line gstack renders for a PR body, its receipt block or a GitHub post. The public
 * form is an opaque id and REDACTED_REASON; the fingerprint and reason stay where they were recorded, in the private
 * approval record (`gstack-approvals list`) or the local review files. This holds on every repository, whatever its
 * visibility: the rendered lines are compared word for word at receipt write and at land, so they cannot depend on a
 * visibility lookup that can fail or change, and a private repository can go public with its PR history.
 */
import { createHash } from 'node:crypto';
import { parsePassQualifiedLedgerId } from './review-ledger-id';

/** The finding categories that are security class: the security, red-team/cross-cutting and targeted auth and secret reviewers. */
export const SECURITY_CATEGORIES: readonly string[] = ['security', 'auth', 'secret', 'red-team', 'cross-cutting'];
const SECURITY_CAT_SET = new Set(SECURITY_CATEGORIES.map(c => c.toLowerCase()));
const STRICT_SECURITY_CAT_SET = new Set(['security', 'auth', 'secret']);
const OPAQUE_SECURITY_HASH_RE = /^sf-[0-9a-f]{12}$/;
const OPAQUE_PASS_DIR_RE = /^(?:p[1-9]\d*(?:-voices)?|fc\d*|fix-check)$/;
export const REDACTED_FINDING = 'redacted';
export const REDACTED_REASON = 'security finding, details recorded privately';
export const REDACTED_WORDS = 'recorded privately';

const FINGERPRINT_SECURITY = new RegExp(`^.+:\\d*:(?:${SECURITY_CATEGORIES.join('|')})(?![\\w-])`, 'im');
const RAW_FINGERPRINT = new RegExp(`[^\\s\`'"(\\[<>|]+:\\d+:(?:${SECURITY_CATEGORIES.join('|')})(?![\\w-])`, 'gi');

/** Whether a finding is security class, by its category, its reviewer or its fingerprint's `path:line:category` (including multi-segment fingerprints). */
export function isSecurityFinding(f: string | { fingerprint?: unknown; category?: unknown; specialist?: unknown }): boolean {
  const o = typeof f === 'string' ? { fingerprint: f } : f;
  if (typeof o.fingerprint === 'string' && FINGERPRINT_SECURITY.test(o.fingerprint)) return true;
  return [o.category, o.specialist].some(c => typeof c === 'string' && SECURITY_CATEGORIES.includes(c.toLowerCase()));
}

/** An id for a finding that names neither its location nor its text, and that cannot be guessed from the repository's paths alone. */
export const opaqueFindingId = (fingerprint: string, detail: string) => 'sf-' + createHash('sha256').update(`${fingerprint}\u0000${detail}`).digest('hex').slice(0, 12);

function matchSecurityRaiser(v: unknown, cats: ReadonlySet<string>): boolean {
  if (typeof v !== 'string' || v.includes(':') || v.includes('.')) return false;
  const norm = v.trim().replace(/#.*$/, '').toLowerCase().replace(/[\s_]+/g, '-');
  return norm.length > 0 && norm.split('/').some(seg => cats.has(seg));
}
export const isSecurityRaiser = (v: unknown): boolean => matchSecurityRaiser(v, SECURITY_CAT_SET);
export const isStrictSecurityRaiser = (v: unknown): boolean => matchSecurityRaiser(v, STRICT_SECURITY_CAT_SET);
function matchSecurityLedgerId(id: unknown, cats: ReadonlySet<string>): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (OPAQUE_SECURITY_HASH_RE.test(trimmed)) return true;
  if (!trimmed.includes('#') || trimmed.includes(':')) return false;
  const parsed = parsePassQualifiedLedgerId(trimmed);
  const effective = parsed && OPAQUE_PASS_DIR_RE.test(parsed.passDir) ? parsed.bareId : trimmed;
  return (effective.split('#')[0] ?? '').split('/').some(s => cats.has(s.trim().toLowerCase().replace(/[\s_]+/g, '-')));
}
export const isSecurityLedgerId = (id: unknown): boolean => matchSecurityLedgerId(id, SECURITY_CAT_SET);
export const isStrictSecurityLedgerId = (id: unknown): boolean => matchSecurityLedgerId(id, STRICT_SECURITY_CAT_SET);

/** Every raw security-class fingerprint (`path:line:security` and the like) in text bound for a public surface. */
export const securityFingerprints = (text: string): string[] => [...new Set(text.match(RAW_FINGERPRINT) ?? [])];
