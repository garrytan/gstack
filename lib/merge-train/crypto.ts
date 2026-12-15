/**
 * Pure deterministic hashing, SHA-256, inductive expected-tree binding, and
 * Tier-A + Tier-B required-checks cryptographic digest helpers.
 */
import type {
  AncestorBinding,
  CheckStatusRecord,
  MergeMethod,
} from './types';

/** Deterministic 32-hex FNV-1a mixer (pure JS, zero external deps). */
export function deterministicDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  const partA = h1.toString(16).padStart(8, '0');
  const partB = h2.toString(16).padStart(8, '0');
  let h3 = 0x9e3779b9 ^ h1;
  let h4 = 0x85ebca6b ^ h2;
  for (let i = input.length - 1; i >= 0; i--) {
    const ch = input.charCodeAt(i);
    h3 = Math.imul(h3 ^ ch, 0x01000193) >>> 0;
    h4 = Math.imul(h4 ^ (ch << 1), 0x01000193) >>> 0;
  }
  return `${partA}${partB}${h3.toString(16).padStart(8, '0')}${h4.toString(16).padStart(8, '0')}`;
}

/** Deterministic 40-char lowercase hex Git SHA. */
export function deterministicGitSha(input: string): string {
  return (deterministicDigest(`git40a::${input}`) + deterministicDigest(`git40b::${input}`)).slice(0, 40);
}

/** Deterministic 64-char lowercase hex digest. */
export function deterministicSha256Hex(input: string): string {
  return (deterministicDigest(`sha64a::${input}`) + deterministicDigest(`sha64b::${input}`)).slice(0, 64);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure FIPS 180-4 SHA-256 returning 64-char lowercase hex. */
export function computeSha256Hex(input: string | Uint8Array): string {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const bitLenHi = Math.floor((data.length * 8) / 0x100000000);
  const bitLenLo = (data.length * 8) >>> 0;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

/**
 * Computes inductive expected landed tree SHA incorporating immediate parent tree,
 * PR head SHA, and merge_method topology.
 */
export function computeExpectedLandedTreeSha(
  baseTreeSha: string,
  ancestors: readonly AncestorBinding[],
  prHeadSha: string,
  mergeMethod: MergeMethod,
): string {
  const parentTreeSha =
    ancestors.length > 0 ? ancestors[ancestors.length - 1].expectedLandedTreeSha : baseTreeSha;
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
  if (observedRerootTreeSha !== undefined) {
    return observedRerootTreeSha === expectedLandedTreeSha;
  }
  return computeExpectedLandedTreeSha(newBaseTreeSha, [], prHeadSha, mergeMethod) === expectedLandedTreeSha;
}

/**
 * Deterministic check-run recency comparison: compares timestamps on the same
 * epoch-ms scale (startedAtMs / completedAtMs) and checkRunId separately —
 * never compares epoch ms against checkRunId. A newer pending rerun (higher
 * startedAtMs or checkRunId) always supersedes an older completed success.
 */
export function isNewerCheckRun(prev: CheckStatusRecord, next: CheckStatusRecord): boolean {
  const prevTs = prev.completedAtMs ?? prev.startedAtMs;
  const nextTs = next.completedAtMs ?? next.startedAtMs;
  if (prevTs !== undefined && nextTs !== undefined) {
    if (nextTs !== prevTs) return nextTs > prevTs;
    if (next.startedAtMs !== undefined && prev.startedAtMs !== undefined && next.startedAtMs !== prev.startedAtMs) {
      return next.startedAtMs > prev.startedAtMs;
    }
  }
  if (prev.checkRunId !== undefined && next.checkRunId !== undefined && next.checkRunId !== prev.checkRunId) {
    return next.checkRunId > prev.checkRunId;
  }
  return true;
}

/**
 * Cryptographic digest over BOTH Tier-A ruleset checks and Tier-B full-CI checks
 * (excluding post-merge closed-event runs). Unobserved Tier-B hashes as unobserved@0.
 */
export function computeRequiredChecksDigest(
  requiredChecks: readonly string[],
  integrationId: number,
  observedChecks: readonly CheckStatusRecord[],
  tierBRequiredChecks: readonly string[] = [],
  observedTierBChecks?: readonly CheckStatusRecord[],
): string {
  const byName = new Map<string, CheckStatusRecord>();
  for (const c of observedChecks) {
    if (c.triggerEvent === 'closed') continue;
    const prev = byName.get(c.name);
    if (!prev || isNewerCheckRun(prev, c)) byName.set(c.name, c);
  }
  const tierANormalized = [...requiredChecks]
    .sort()
    .map((name) => {
      const rec = byName.get(name);
      return `${name}=${rec ? `${rec.conclusion}@${rec.integrationId}` : 'missing@0'}`;
    })
    .join(';');

  const tierBByName = new Map<string, CheckStatusRecord>();
  if (observedTierBChecks !== undefined) {
    for (const c of observedTierBChecks) {
      if (c.triggerEvent === 'closed') continue;
      const prev = tierBByName.get(c.name);
      if (!prev || isNewerCheckRun(prev, c)) tierBByName.set(c.name, c);
    }
  }
  const tierBNormalized = [...tierBRequiredChecks]
    .sort()
    .map((name) => {
      if (observedTierBChecks === undefined) return `tierB:${name}=unobserved@0`;
      const rec = tierBByName.get(name);
      return `tierB:${name}=${rec ? `${rec.conclusion}@${rec.integrationId}` : 'missing@0'}`;
    })
    .join(';');

  return computeSha256Hex(
    `checks::${integrationId}::tierA:${tierANormalized}::tierB:${tierBNormalized}`,
  );
}
