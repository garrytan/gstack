/**
 * Pure deterministic hashing, SHA-256, inductive expected-tree binding,
 * strictly transitive check-run recency ordering, and Tier-A + Tier-B digests.
 */
import * as crypto from 'node:crypto';
import type { AncestorBinding, CheckStatusRecord, MergeMethod } from './types';

const SHA40_RE = /^[0-9a-f]{40}$/i;
const ZERO_SHA40_RE = /^0{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export const isValidSha40 = (v: unknown): v is string => typeof v === 'string' && SHA40_RE.test(v);
export const isValidNonZeroSha40 = (v: unknown): v is string => isValidSha40(v) && !ZERO_SHA40_RE.test(v);
export const isValidSha256Hex = (v: unknown): v is string => typeof v === 'string' && SHA256_RE.test(v);

const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/;

/** Strict RFC 3339 / UTC ISO-8601 timestamp validator rejecting loose Date.parse strings. */
export function isStrictUtcIso(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = v.match(UTC_ISO_RE);
  if (!m) return false;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return false;
  const d = new Date(ms);
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() + 1 === Number(m[2]) && d.getUTCDate() === Number(m[3])
    && d.getUTCHours() === Number(m[4]) && d.getUTCMinutes() === Number(m[5]) && d.getUTCSeconds() === Number(m[6]);
}

/** Deterministic 32-hex FNV-1a mixer (pure JS, zero external deps). */
export function deterministicDigest(input: string): string {
  let h1 = 0x811c9dc5, h2 = 0xcbf29ce4;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x01000193) >>> 0;
  }
  let h3 = 0x9e3779b9 ^ h1, h4 = 0x85ebca6b ^ h2;
  for (let i = input.length - 1; i >= 0; i--) {
    const ch = input.charCodeAt(i);
    h3 = Math.imul(h3 ^ ch, 0x01000193) >>> 0;
    h4 = Math.imul(h4 ^ (ch << 1), 0x01000193) >>> 0;
  }
  return [h1, h2, h3, h4].map((v) => v.toString(16).padStart(8, '0')).join('');
}

export const deterministicGitSha = (input: string): string =>
  (deterministicDigest(`git40a::${input}`) + deterministicDigest(`git40b::${input}`)).slice(0, 40);
export const computeSha256Hex = (input: string | Uint8Array): string =>
  crypto.createHash('sha256').update(input).digest('hex');
export const deterministicSha256Hex = (input: string): string => computeSha256Hex(input);

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'ssh.github.com', 'git.capy.ai']);
const BARE_GITHUB_SLUG_RE = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/*$/;

/** Normalizes GitHub and non-GitHub remote URLs matching crew/lib/ship-queue-train-record.ts:normalizeRemoteUrl. */
export function normalizeRepoRemoteUrl(repoOrUrl: string): string {
  const raw = repoOrUrl.trim();
  const stripped = raw.replace(/^([a-z+]+:\/\/)[^/?#]+@/i, '$1');
  const urlMatch = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/*$/i.exec(stripped);
  if (urlMatch && GITHUB_HOSTS.has(urlMatch[1].toLowerCase())) {
    return `https://github.com/${urlMatch[2].toLowerCase()}/${urlMatch[3].toLowerCase()}`;
  }
  const slugMatch = BARE_GITHUB_SLUG_RE.exec(raw);
  if (slugMatch) {
    return `https://github.com/${slugMatch[1].toLowerCase()}/${slugMatch[2].toLowerCase()}`;
  }
  return stripped
    .replace(/\.git$/, '')
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/\/+$/, '');
}

/** Computes the 16-hex SHA-256 repository identity key matching ship-queue normalizeRemoteUrl. */
export const computeRepoIdentityKey = (repoOrUrl: string): string =>
  computeSha256Hex(normalizeRepoRemoteUrl(repoOrUrl)).slice(0, 16);

/** Computes inductive expected landed tree SHA incorporating parent tree, PR head, and merge method. */
export function computeExpectedLandedTreeSha(
  baseTreeSha: string, ancestors: readonly AncestorBinding[], prHeadSha: string, mergeMethod: MergeMethod,
): string {
  const parentTreeSha = ancestors.length > 0 ? ancestors[ancestors.length - 1].expectedLandedTreeSha : baseTreeSha;
  return deterministicGitSha(`tree::${parentTreeSha.toLowerCase()}::${prHeadSha.toLowerCase()}::${mergeMethod}`);
}

/** Re-verifies expected tree parity on re-rooting (fail-closed on invalid/zero SHAs). */
export function verifyRerootTree(
  newBaseTreeSha: string, prHeadSha: string, mergeMethod: MergeMethod, expectedLandedTreeSha: string, observedRerootTreeSha?: string,
): boolean {
  if (!isValidNonZeroSha40(expectedLandedTreeSha)) return false;
  if (observedRerootTreeSha !== undefined) {
    return isValidNonZeroSha40(observedRerootTreeSha) && observedRerootTreeSha.toLowerCase() === expectedLandedTreeSha.toLowerCase();
  }
  if (!isValidNonZeroSha40(newBaseTreeSha) || !isValidNonZeroSha40(prHeadSha)) return false;
  return computeExpectedLandedTreeSha(newBaseTreeSha, [], prHeadSha, mergeMethod).toLowerCase() === expectedLandedTreeSha.toLowerCase();
}

const finiteNum = (v: number | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const CONCLUSION_RANK: Readonly<Record<string, number>> = Object.freeze(Object.assign(Object.create(null), {
  success: 0, neutral: 1, skipped: 2, pending: 3, stale: 4, cancelled: 5,
  timed_out: 6, action_required: 7, missing: 8, unknown: 9, failure: 10, startup_failure: 11,
}));

/** Total lexicographic key guaranteeing strict weak ordering and permutation-invariant tie-breaking. */
function checkRunOrderKey(r: CheckStatusRecord): readonly [number, number, number, number, number, number, number, number] {
  const id = finiteNum(r.checkRunId), start = finiteNum(r.startedAtMs), end = finiteNum(r.completedAtMs);
  const startRank = start !== null ? 1 : (r.conclusion === 'success' ? 0 : 2);
  const intId = finiteNum(r.integrationId) ?? Number.NEGATIVE_INFINITY;
  return [
    id !== null ? 1 : 0, id ?? Number.NEGATIVE_INFINITY,
    startRank, start ?? end ?? Number.NEGATIVE_INFINITY,
    end ?? Number.NEGATIVE_INFINITY, r.conclusion === 'success' ? 0 : 1,
    CONCLUSION_RANK[r.conclusion] ?? 12, intId,
  ];
}

/** Total strict-weak-order comparator over CheckStatusRecord recency (<0 means next is newer than prev). */
export function compareCheckRunRecency(prev: CheckStatusRecord, next: CheckStatusRecord): number {
  const ka = checkRunOrderKey(prev), kb = checkRunOrderKey(next);
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
  return 0;
}

/** Strictly transitive recency predicate: true iff next strictly outranks prev. */
export const isNewerCheckRun = (prev: CheckStatusRecord, next: CheckStatusRecord): boolean =>
  compareCheckRunRecency(prev, next) < 0;

function isProvenNewerThanFailure(green: CheckStatusRecord, bad: CheckStatusRecord): boolean {
  const gStart = finiteNum(green.startedAtMs);
  if (gStart === null) return false;
  const bStart = finiteNum(bad.startedAtMs), bEnd = finiteNum(bad.completedAtMs);
  if (bStart !== null) return gStart > bStart;
  return bEnd !== null && gStart > bEnd;
}

function moreConstrainingOtherFailure(prev: CheckStatusRecord | undefined, next: CheckStatusRecord): CheckStatusRecord {
  if (!prev) return next;
  const pEnd = finiteNum(prev.completedAtMs), nEnd = finiteNum(next.completedAtMs);
  if (pEnd === null && nEnd !== null) return prev;
  if (nEnd === null && pEnd !== null) return next;
  if (pEnd !== null && nEnd !== null && pEnd !== nEnd) return nEnd > pEnd ? next : prev;
  return isNewerCheckRun(prev, next) ? next : prev;
}

function moreRecentBadStart(prev: CheckStatusRecord | undefined, next: CheckStatusRecord): CheckStatusRecord {
  if (!prev) return next;
  const ps = finiteNum(prev.startedAtMs)!, ns = finiteNum(next.startedAtMs)!;
  if (ps !== ns) return ns > ps ? next : prev;
  return isNewerCheckRun(prev, next) ? next : prev;
}

function selectGroupWinner(recs: readonly CheckStatusRecord[]): CheckStatusRecord | undefined {
  let withId: CheckStatusRecord | undefined, withStart: CheckStatusRecord | undefined;
  let latestBadAnonStart: CheckStatusRecord | undefined, latestBadIdStart: CheckStatusRecord | undefined;
  let latestBadIdEndOnly: CheckStatusRecord | undefined;
  let other: CheckStatusRecord | undefined, blockingOther: CheckStatusRecord | undefined;
  for (const c of recs) {
    if (finiteNum(c.checkRunId) !== null) {
      if (!withId || isNewerCheckRun(withId, c)) withId = c;
      if (c.conclusion !== 'success') {
        if (finiteNum(c.startedAtMs) !== null) latestBadIdStart = moreRecentBadStart(latestBadIdStart, c);
        else if (finiteNum(c.completedAtMs) !== null) latestBadIdEndOnly = moreConstrainingOtherFailure(latestBadIdEndOnly, c);
      }
    } else if (finiteNum(c.startedAtMs) !== null) {
      if (!withStart || isNewerCheckRun(withStart, c)) withStart = c;
      if (c.conclusion !== 'success') latestBadAnonStart = moreRecentBadStart(latestBadAnonStart, c);
    } else {
      if (!other || isNewerCheckRun(other, c)) other = c;
      if (c.conclusion !== 'success') blockingOther = moreConstrainingOtherFailure(blockingOther, c);
    }
  }
  if (withId) {
    if (withId.conclusion !== 'success') return withId;
    if (blockingOther && !isProvenNewerThanFailure(withId, blockingOther)) return blockingOther;
    if (latestBadAnonStart && !isProvenNewerThanFailure(withId, latestBadAnonStart)) return latestBadAnonStart;
    if (latestBadIdStart && !isProvenNewerThanFailure(withId, latestBadIdStart)) return latestBadIdStart;
    if (latestBadIdEndOnly && !isProvenNewerThanFailure(withId, latestBadIdEndOnly)) return latestBadIdEndOnly;
    return withId;
  }
  if (withStart) {
    if (withStart.conclusion !== 'success') return withStart;
    if (blockingOther && !isProvenNewerThanFailure(withStart, blockingOther)) return blockingOther;
    if (latestBadAnonStart && !isProvenNewerThanFailure(withStart, latestBadAnonStart)) return latestBadAnonStart;
    return withStart;
  }
  return blockingOther ?? other;
}

/** Monotone, permutation-invariant, fail-closed latest-check-run selector per context (head-SHA & optional integration-ID bound). */
export function selectLatestCheckRunsByName(
  recs: readonly CheckStatusRecord[], expectedHeadSha?: string, requiredIntegrationId?: number,
): Map<string, CheckStatusRecord> {
  const normExpected = expectedHeadSha?.toLowerCase();
  const byName = new Map<string, CheckStatusRecord[]>();
  for (const c of recs) {
    if (c.triggerEvent === 'closed') continue;
    if (normExpected !== undefined && (!isValidNonZeroSha40(c.headSha) || c.headSha.toLowerCase() !== normExpected)) continue;
    let bucket = byName.get(c.name);
    if (!bucket) { bucket = []; byName.set(c.name, bucket); }
    bucket.push(c);
  }
  const out = new Map<string, CheckStatusRecord>();
  for (const [name, bucket] of byName) {
    const preferred = requiredIntegrationId !== undefined ? bucket.filter((c) => c.integrationId === requiredIntegrationId) : [];
    const winner = selectGroupWinner(preferred.length > 0 ? preferred : bucket);
    if (winner) out.set(name, winner);
  }
  return out;
}

/** Cryptographic digest over BOTH Tier-A ruleset checks and Tier-B full-CI checks (head-SHA bound). */
export function computeRequiredChecksDigest(
  requiredChecks: readonly string[], integrationId: number, observedChecks: readonly CheckStatusRecord[],
  tierBRequiredChecks: readonly string[] = [], observedTierBChecks?: readonly CheckStatusRecord[], expectedHeadSha?: string,
): string {
  const byName = selectLatestCheckRunsByName(observedChecks, expectedHeadSha, integrationId);
  const fmt = (rec: CheckStatusRecord | undefined): string =>
    (rec ? `${rec.conclusion}@${rec.integrationId}${rec.headSha ? `@${rec.headSha.toLowerCase()}` : ''}` : 'missing@0');
  const tierA = [...requiredChecks].sort().map((n) => `${n}=${fmt(byName.get(n))}`).join(';');
  const tierBMap = observedTierBChecks !== undefined ? selectLatestCheckRunsByName(observedTierBChecks, expectedHeadSha, integrationId) : null;
  const tierB = [...tierBRequiredChecks].sort().map((n) => (
    tierBMap === null ? `tierB:${n}=unobserved@0` : `tierB:${n}=${fmt(tierBMap.get(n))}`
  )).join(';');
  return computeSha256Hex(`checks::${integrationId}::tierA:${tierA}::tierB:${tierB}`);
}
