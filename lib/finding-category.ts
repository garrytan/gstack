/**
 * What a review finding is about, and whether that keeps it blocking whatever its log entry says. A HIGH or CRITICAL finding in a
 * protected category blocks while open; one filed as a note without a category blocks until a reviewer or the judge names it.
 */
import { isSecurityFinding } from './security-findings';

/** Compared after spaces and underscores become hyphens. */
const PROTECTED_CATEGORIES = new Set([
  'data-loss', 'dataloss', 'data-corruption', 'security', 'intrusion', 'auth', 'authn', 'authz', 'authentication', 'authorization', 'permission', 'permissions', 'authority', 'authority-breach', 'access-control', 'branch-protection',
  'privacy', 'privacy-breach', 'privacy-pii', 'secret', 'secrets', 'red-team', 'cross-cutting', 'credential', 'credentials', 'credential-leak', 'credential-exposure',
  'rce', 'injection', 'sql-injection', 'command-injection', 'privilege', 'privileges', 'privilege-escalation', 'trust-boundary', 'catastrophic', 'one-way',
  'irreversible',
]);
/** Names of who raised a finding. As a CRITICAL finding's label the first two protect it; none of them says what it is about. */
const PROTECTING_REVIEWERS = new Set(['red-team', 'cross-cutting']);
const REVIEWERS = new Set([...PROTECTING_REVIEWERS, 'adversarial', 'adversarial-native', 'outside-voice', 'codex', 'fix-check', 'closure-check', 'targeted', 'specialist', 'specialist-batched', 'core', 'qa', 'judge']);
const NOTE_ACTIONS = new Set(['noted', 'skipped', 'kept', 'deferred']);

type Finding = Record<string, unknown>;
const tok = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s_]+/g, '-') : '');
const severityIs = (s: unknown, re: RegExp): boolean => typeof s === 'string' && re.test(s.trim().replace(/^\[|\]$/g, ''));
export const isRank4Severity = (s: unknown): boolean => severityIs(s, /^(?:critical|p0)$/i);
const isHighSeverity = (s: unknown): boolean => severityIs(s, /^(?:high|p1)$/i);
export const isProtectedCategory = (v: unknown): boolean => PROTECTED_CATEGORIES.has(tok(v));

/** The category and reviewer slots of a `path:line:category[:reviewer]` fingerprint: its first and last label after the path. */
const fpLabels = (fp: unknown): string[] => (typeof fp === 'string' ? fp.split(':').slice(1).map(tok).filter(p => p && !/^l?\d[\d,l-]*$/.test(p)) : [])
  .filter((_, i, all) => i === 0 || i === all.length - 1);

export function isCatastrophicOrOneWayFinding(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const f = value as Finding;
  if (f.catastrophic === true || f.one_way === true || ['one-way', 'irreversible'].includes(tok(f.reversibility)) || isProtectedCategory(f.consequence) || isProtectedCategory(f.harm)) return true;
  const critical = isRank4Severity(f.severity) || isRank4Severity(f.severity_tier);
  if (!critical && !isHighSeverity(f.severity) && !isHighSeverity(f.severity_tier)) return false;
  const isReviewer = (v: unknown) => !critical && PROTECTING_REVIEWERS.has(tok(v));
  const slots = fpLabels(f.fingerprint), specialist = isReviewer(f.specialist) ? undefined : f.specialist;
  const named = [tok(f.category), slots.length > 1 ? slots[0] : ''].some(v => v && !isReviewer(v));
  const labels = named ? slots.filter(v => !isReviewer(v)) : slots;
  return isSecurityFinding({ category: f.category, specialist, fingerprint: labels[0] === slots[0] ? f.fingerprint : undefined })
    || [f.category, f.kind, specialist, ...labels].some(isProtectedCategory)
    || (isFiledAsNote(f) && statedCategory(f) === '');
}

/** The category a set of labels names: a protected one wherever it stands, else the first that is not a reviewer's name, else ''. */
export function topicCategory(names: readonly unknown[]): string {
  const topics = names.filter((v): v is string => tok(v) !== '' && !REVIEWERS.has(tok(v)));
  return (topics.find(isProtectedCategory) ?? topics[0] ?? '').trim();
}

/** Whether a row files `f` as a note (noted, skipped, kept or deferred, not blocking). */
export const isFiledAsNote = (f: Finding): boolean => f.blocking !== true && NOTE_ACTIONS.has(tok(f.action));
/** The category a row gives its own finding. */
export const statedCategory = (f: Finding): string => topicCategory([f.category, ...fpLabels(f.fingerprint)]);
