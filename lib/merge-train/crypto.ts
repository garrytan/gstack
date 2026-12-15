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
export const deterministicSha256Hex = (input: string): string =>
  (deterministicDigest(`sha64a::${input}`) + deterministicDigest(`sha64b::${input}`)).slice(0, 64);
export const computeSha256Hex = (input: string | Uint8Array): string =>
  crypto.createHash('sha256').update(input).digest('hex');

/** Computes the 16-hex SHA-256 repository identity key matching ship-queue FreezeRecord. */
export const computeRepoIdentityKey = (repo: string): string =>
  computeSha256Hex(`https://github.com/${repo.trim().toLowerCase().replace(/^\/+|\/+$/g, '')}`).slice(0, 16);

/** Computes inductive expected landed tree SHA incorporating parent tree, PR head, and merge method. */
export function computeExpectedLandedTreeSha(
  baseTreeSha: string, ancestors: readonly AncestorBinding[], prHeadSha: string, mergeMethod: MergeMethod,
): string {
  const parentTreeSha = ancestors.length > 0 ? ancestors[ancestors.length - 1].expectedLandedTreeSha : baseTreeSha;
  return deterministicGitSha(`tree::${parentTreeSha}::${prHeadSha}::${mergeMethod}`);
}

/** Re-verifies expected tree parity on re-rooting (or compares against a real git merge-tree SHA). */
export const verifyRerootTree = (
  newBaseTreeSha: string, prHeadSha: string, mergeMethod: MergeMethod, expectedLandedTreeSha: string, observedRerootTreeSha?: string,
): boolean => (observedRerootTreeSha !== undefined
  ? observedRerootTreeSha === expectedLandedTreeSha
  : computeExpectedLandedTreeSha(newBaseTreeSha, [], prHeadSha, mergeMethod) === expectedLandedTreeSha);

const finiteNum = (v: number | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Total lexicographic key guaranteeing strict weak ordering (irreflexive, asymmetric, strictly transitive). */
function checkRunOrderKey(r: CheckStatusRecord): readonly [number, number, number, number, number, number] {
  const id = finiteNum(r.checkRunId), start = finiteNum(r.startedAtMs), end = finiteNum(r.completedAtMs);
  const startRank = start !== null ? 1 : (r.conclusion === 'success' ? 0 : 2);
  return [
    id !== null ? 1 : 0, id ?? Number.NEGATIVE_INFINITY,
    startRank, start ?? end ?? Number.NEGATIVE_INFINITY,
    end ?? Number.NEGATIVE_INFINITY, r.conclusion === 'success' ? 0 : 1,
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

function reconcileMixedProvenance(primary: CheckStatusRecord, secondary: CheckStatusRecord): CheckStatusRecord {
  if (primary.conclusion !== 'success' && secondary.conclusion === 'success') return primary;
  if (primary.conclusion === 'success' && secondary.conclusion !== 'success') {
    const pStart = finiteNum(primary.startedAtMs), sStart = finiteNum(secondary.startedAtMs), sEnd = finiteNum(secondary.completedAtMs);
    const clearlyNewer = pStart !== null && ((sStart !== null && pStart > sStart) || (sStart === null && sEnd !== null && pStart > sEnd));
    return clearlyNewer ? primary : secondary;
  }
  return primary;
}

/** Permutation-invariant, fail-closed latest-check-run selector per context (filtering to expectedHeadSha when provided). */
export function selectLatestCheckRunsByName(
  recs: readonly CheckStatusRecord[], expectedHeadSha?: string,
): Map<string, CheckStatusRecord> {
  const normExpected = expectedHeadSha?.toLowerCase();
  const groups = new Map<string, { withId?: CheckStatusRecord; withStart?: CheckStatusRecord; other?: CheckStatusRecord }>();
  for (const c of recs) {
    if (c.triggerEvent === 'closed') continue;
    if (normExpected !== undefined && (!isValidNonZeroSha40(c.headSha) || c.headSha.toLowerCase() !== normExpected)) continue;
    let g = groups.get(c.name);
    if (!g) { g = {}; groups.set(c.name, g); }
    if (finiteNum(c.checkRunId) !== null) { if (!g.withId || isNewerCheckRun(g.withId, c)) g.withId = c; }
    else if (finiteNum(c.startedAtMs) !== null) { if (!g.withStart || isNewerCheckRun(g.withStart, c)) g.withStart = c; }
    else if (!g.other || isNewerCheckRun(g.other, c)) g.other = c;
  }
  const out = new Map<string, CheckStatusRecord>();
  for (const [name, g] of groups) {
    const bestNoId = g.withStart && g.other ? reconcileMixedProvenance(g.withStart, g.other) : (g.withStart ?? g.other);
    const winner = g.withId && bestNoId ? reconcileMixedProvenance(g.withId, bestNoId) : (g.withId ?? bestNoId);
    if (winner) out.set(name, winner);
  }
  return out;
}

/** Cryptographic digest over BOTH Tier-A ruleset checks and Tier-B full-CI checks (head-SHA bound). */
export function computeRequiredChecksDigest(
  requiredChecks: readonly string[], integrationId: number, observedChecks: readonly CheckStatusRecord[],
  tierBRequiredChecks: readonly string[] = [], observedTierBChecks?: readonly CheckStatusRecord[], expectedHeadSha?: string,
): string {
  const byName = selectLatestCheckRunsByName(observedChecks, expectedHeadSha);
  const fmt = (rec: CheckStatusRecord | undefined): string =>
    (rec ? `${rec.conclusion}@${rec.integrationId}${rec.headSha ? `@${rec.headSha.toLowerCase()}` : ''}` : 'missing@0');
  const tierA = [...requiredChecks].sort().map((n) => `${n}=${fmt(byName.get(n))}`).join(';');
  const tierBMap = observedTierBChecks !== undefined ? selectLatestCheckRunsByName(observedTierBChecks, expectedHeadSha) : null;
  const tierB = [...tierBRequiredChecks].sort().map((n) => (
    tierBMap === null ? `tierB:${n}=unobserved@0` : `tierB:${n}=${fmt(tierBMap.get(n))}`
  )).join(';');
  return computeSha256Hex(`checks::${integrationId}::tierA:${tierA}::tierB:${tierB}`);
}
