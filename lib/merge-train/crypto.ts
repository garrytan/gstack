/**
 * Pure deterministic hashing, SHA-256, inductive expected-tree binding,
 * check-run recency ordering, and Tier-A + Tier-B required-checks digests.
 */
import * as crypto from 'node:crypto';
import type { AncestorBinding, CheckStatusRecord, MergeMethod } from './types';

/** Deterministic 32-hex FNV-1a mixer (pure JS, zero external deps). */
export function deterministicDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x01000193) >>> 0;
  }
  let h3 = 0x9e3779b9 ^ h1;
  let h4 = 0x85ebca6b ^ h2;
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

/** Computes inductive expected landed tree SHA incorporating parent tree, PR head, and merge method. */
export function computeExpectedLandedTreeSha(
  baseTreeSha: string,
  ancestors: readonly AncestorBinding[],
  prHeadSha: string,
  mergeMethod: MergeMethod,
): string {
  const parentTreeSha = ancestors.length > 0 ? ancestors[ancestors.length - 1].expectedLandedTreeSha : baseTreeSha;
  return deterministicGitSha(`tree::${parentTreeSha}::${prHeadSha}::${mergeMethod}`);
}

/** Re-verifies expected tree parity on re-rooting (or compares against a real git merge-tree SHA). */
export function verifyRerootTree(
  newBaseTreeSha: string,
  prHeadSha: string,
  mergeMethod: MergeMethod,
  expectedLandedTreeSha: string,
  observedRerootTreeSha?: string,
): boolean {
  if (observedRerootTreeSha !== undefined) return observedRerootTreeSha === expectedLandedTreeSha;
  return computeExpectedLandedTreeSha(newBaseTreeSha, [], prHeadSha, mergeMethod) === expectedLandedTreeSha;
}

/**
 * Fail-closed check-run recency comparison:
 * 1. Different checkRunIds -> higher checkRunId wins.
 * 2. Both startedAtMs present -> higher startedAtMs wins (so an older slow pass
 *    never masks a newer pending or fast-failing rerun); equal startedAtMs breaks
 *    ties by completedAtMs (completed supersedes in-progress for the same run).
 * 3. Neither has startedAtMs -> compare completedAtMs.
 * 4. Incomparable mixed timestamps -> fail closed so green never masks non-green.
 */
export function isNewerCheckRun(prev: CheckStatusRecord, next: CheckStatusRecord): boolean {
  if (prev.checkRunId !== undefined && next.checkRunId !== undefined && next.checkRunId !== prev.checkRunId) {
    return next.checkRunId > prev.checkRunId;
  }
  if (prev.startedAtMs !== undefined && next.startedAtMs !== undefined) {
    if (next.startedAtMs !== prev.startedAtMs) return next.startedAtMs > prev.startedAtMs;
    if (prev.completedAtMs !== undefined && next.completedAtMs !== undefined && next.completedAtMs !== prev.completedAtMs) {
      return next.completedAtMs > prev.completedAtMs;
    }
    if (next.completedAtMs !== undefined && prev.completedAtMs === undefined) return true;
    if (prev.completedAtMs !== undefined && next.completedAtMs === undefined) return false;
  } else if (prev.startedAtMs === undefined && next.startedAtMs === undefined) {
    if (prev.completedAtMs !== undefined && next.completedAtMs !== undefined && next.completedAtMs !== prev.completedAtMs) {
      return next.completedAtMs > prev.completedAtMs;
    }
  } else if (next.startedAtMs !== undefined && prev.completedAtMs !== undefined && next.startedAtMs >= prev.completedAtMs) {
    return true;
  } else if (prev.startedAtMs !== undefined && next.completedAtMs !== undefined && prev.startedAtMs >= next.completedAtMs) {
    return false;
  }
  if (prev.conclusion !== 'success' && next.conclusion === 'success') return false;
  if (prev.conclusion === 'success' && next.conclusion !== 'success') return true;
  return true;
}

/** Cryptographic digest over BOTH Tier-A ruleset checks and Tier-B full-CI checks. */
export function computeRequiredChecksDigest(
  requiredChecks: readonly string[],
  integrationId: number,
  observedChecks: readonly CheckStatusRecord[],
  tierBRequiredChecks: readonly string[] = [],
  observedTierBChecks?: readonly CheckStatusRecord[],
): string {
  const indexLatest = (recs: readonly CheckStatusRecord[]): Map<string, CheckStatusRecord> => {
    const map = new Map<string, CheckStatusRecord>();
    for (const c of recs) {
      if (c.triggerEvent === 'closed') continue;
      const prev = map.get(c.name);
      if (!prev || isNewerCheckRun(prev, c)) map.set(c.name, c);
    }
    return map;
  };
  const byName = indexLatest(observedChecks);
  const tierA = [...requiredChecks].sort().map((n) => {
    const rec = byName.get(n);
    return `${n}=${rec ? `${rec.conclusion}@${rec.integrationId}` : 'missing@0'}`;
  }).join(';');
  const tierBMap = observedTierBChecks !== undefined ? indexLatest(observedTierBChecks) : null;
  const tierB = [...tierBRequiredChecks].sort().map((n) => {
    if (tierBMap === null) return `tierB:${n}=unobserved@0`;
    const rec = tierBMap.get(n);
    return `tierB:${n}=${rec ? `${rec.conclusion}@${rec.integrationId}` : 'missing@0'}`;
  }).join(';');
  return computeSha256Hex(`checks::${integrationId}::tierA:${tierA}::tierB:${tierB}`);
}
