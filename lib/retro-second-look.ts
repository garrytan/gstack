/**
 * retro-second-look — "Changes worth a second look" metrics for /retro:
 *
 *   1. Explicit linked reverts — reuses REVERT_SUBJECT_RE and REVERT_BODY_RE
 *      from lib/bug-mine-classify.ts plus bin/gstack-retro-metrics's
 *      ^v[0-9][0-9.]* prefix strip, and verifies that the cited commit/PR/title
 *      resolves to an earlier change on the analyzed ref (excluding squashed
 *      PR-branch sub-commit bullets so routine PRs never misattribute as reverts).
 *   2. Unlabeled 48-hour same-file production follow-up touches — strictly
 *      separated from reverts and framed as clues worth a glance, NEVER as a
 *      defect rate, and never estimating token counts from git. Walks mainline
 *      first-parent history with NUL-delimited path output (--first-parent -m
 *      --name-only -z) and GIT_NO_LAZY_FETCH=1 so no blobs are fetched, merge
 *      resolutions are captured, and intra-branch WIP commits do not inflate
 *      counts. Incomplete history, lookup failures, or <48h windows emit unavailable.
 *
 * Local git reads only (zero network ops, zero third-party deps).
 * CLI (bin/gstack-retro-metrics): --ref <ref> --since-epoch <s> [--until-epoch <s>] [--obs-epoch <s> | --min-obs-epoch <s>]
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyPath, REVERT_BODY_RE, REVERT_SUBJECT_RE } from './bug-mine-classify';
import {
  decodeRawGitPath,
  extractDirectSubjectShas,
  extractFallbackRevertShas,
  extractLooseConventionalShas,
  extractPrCandidates,
  matchPrLanding,
  matchesPrLandingIdentity,
  matchesTitleLandingIdentity,
  normalizeSubjectForTitleMatch,
  parseConfiguredRemoteSlugs,
  parseNameOnlyZCommits,
  parseOriginRepoSlug,
  QUOTED_REVERT_RE,
  sanitizeLineField,
  stripSquashBullets,
  stripVersionPrefix,
  unwrapMergeCommit,
  UTF8_LOSSY,
  type SecondLookCommit,
} from './retro-second-look-parse';
import { spawnSync } from './spawn-sync';

export {
  decodeRawGitPath,
  matchesPrLandingIdentity,
  matchesTitleLandingIdentity,
  parseConfiguredRemoteSlugs,
  parseNameOnlyZCommits,
  parseOriginRepoSlug,
  stripVersionPrefix,
  type SecondLookCommit,
};

export const FOLLOWUP_WINDOW_SECONDS = 48 * 3600;
export const MAX_REVERT_LINES = 20;
export const MAX_FOLLOWUP_FILES = 5;

const PURE_RELEASE_RE =
  /^(?:v?\d+\.\d+\.\d+(?:\.\d+)?(?:\s+release\b|\s*$|\s*\([#!]\d+\)\s*$)|bump version\b|release\s+v?\d+\.\d+|chore\(release\):|chore:\s*(?:release\b|stamp\b|bump\s+(?:version\b|v?\d+\.\d+)))/i;
const GENERATED_DIR_RE =
  /(^|\/)(\.build|build|dist|out|target|vendor|node_modules|DerivedData|\.next|\.nuxt|__pycache__|coverage)\//;
const EXTRA_TEST_BASENAME_RE = /(?:\.(?:bats|tftest\.hcl)$|\.(?:test|spec)\.|_test\.|_spec\.)/i;
const ENGINE_SIDECAR_RE = /\.(?:uid|import|meta)$/i;
const EXTRA_PROSE_RE = /(?:^|\/)documentation\/|\.markdown$/i;
const VERSION_META_FILES = new Set(['VERSION', 'package.json']);
const GIT_TIMEOUT_MS = 30_000;
const LOOKUP_BUDGET_MS = 15_000;
const MAX_TITLE_SCAN = 500;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export type AncestorOutcome = { status: 'yes' } | { status: 'no' } | { status: 'error'; reason: string };
export type PriorLookupOutcome =
  | { status: 'found'; shortSha: string }
  | { status: 'miss' }
  | { status: 'foreign' }
  | { status: 'ambiguous' }
  | { status: 'error'; reason: string };
export interface TargetResolver {
  isAncestor(targetSha: string, parentRef: string): AncestorOutcome;
  findPriorByPr(parentRef: string, prRef: string, repoQualifier?: string): PriorLookupOutcome;
  findPriorByTitle(parentRef: string, quotedTitle: string): PriorLookupOutcome;
}
export interface LinkedRevert {
  shortSha: string; target: string;
  kind: 'body-sha' | 'subject-pr' | 'subject-title' | 'subject-sha'; subject: string;
}
export interface FollowUpFileSummary { file: string; count: number; sample: string; }
export type RevertReport = { status: 'ok'; reverts: LinkedRevert[] } | { status: 'unavailable'; reason: string };
export type FollowUpReport =
  | { status: 'ok'; followedCommits: number; settledCommits: number; unsettledCommits: number; anchoredToRefTip: boolean; topFiles: FollowUpFileSummary[] }
  | { status: 'unavailable'; reason: string };
export interface SecondLookResult { reverts: RevertReport; followups: FollowUpReport; }
export interface SecondLookInput {
  commits: readonly SecondLookCommit[]; sinceEpoch: number; untilEpoch?: number; obsEpoch?: number; minObsEpoch?: number;
  refTipEpoch: number; isShallow: boolean; shallowBoundaryEpoch: number | null;
  shallowError?: string | null; resolver: TargetResolver;
}
export type RevertVerdict =
  | { status: 'linked'; revert: LinkedRevert }
  | { status: 'unlinked-revert'; reason: 'ambiguous' | 'foreign' }
  | { status: 'unverifiable-shallow'; target: string }
  | { status: 'error'; reason: string }
  | { status: 'none' };

export interface PriorLogEntry { shortSha: string; parentCount: number; subject: string; body: string; }
interface GitResult { status: number | null; stdout: string; stderr: string; runtimeError: string | null; }
interface GitRawResult { status: number | null; stdout: Buffer; stderr: string; runtimeError: string | null; }

export function isEligibleProductionFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || GENERATED_DIR_RE.test(norm) || VERSION_META_FILES.has(norm)) return false;
  if (EXTRA_PROSE_RE.test(norm)) return false;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (ENGINE_SIDECAR_RE.test(base) || EXTRA_TEST_BASENAME_RE.test(base)) return false;
  return classifyPath(norm) === 'production';
}
export function isPureReleaseCommit(subject: string): boolean {
  return PURE_RELEASE_RE.test(subject.trim());
}

function extractBodyRevertShas(text: string): string[] {
  const shas: string[] = [];
  for (const m of text.matchAll(new RegExp(REVERT_BODY_RE.source, 'gi'))) {
    const shaMatch = m[0].match(/([0-9a-f]{7,64})$/i);
    if (shaMatch) shas.push(shaMatch[1]!);
  }
  return shas;
}

function checkAncestorCandidates(
  shas: readonly string[],
  parentRef: string,
  resolver: TargetResolver,
  commit: SecondLookCommit,
  kind: 'body-sha' | 'subject-sha',
): RevertVerdict | null {
  for (const sha of shas) {
    const anc = resolver.isAncestor(sha, parentRef);
    if (anc.status === 'error') return { status: 'error', reason: anc.reason };
    if (anc.status === 'yes') {
      return { status: 'linked', revert: { shortSha: commit.shortSha, kind, target: sha.slice(0, 10), subject: commit.subject } };
    }
  }
  return null;
}

export function classifyLinkedRevert(commit: SecondLookCommit, resolver: TargetResolver, isShallow: boolean): RevertVerdict {
  if (commit.parentCount === 0) return { status: 'none' };
  const parentRef = `${commit.sha}^1`;
  const { subject: effectiveSubject, body: effectiveBody, selfPr } = unwrapMergeCommit(commit);
  const stripped = stripVersionPrefix(effectiveSubject);
  const subjIsRevert = REVERT_SUBJECT_RE.test(stripped);
  const bodyShas = extractBodyRevertShas(stripSquashBullets(effectiveBody));

  const bodyHit = checkAncestorCandidates(bodyShas, parentRef, resolver, commit, 'body-sha');
  if (bodyHit) return bodyHit;
  if (!subjIsRevert) {
    return isShallow && bodyShas.length > 0 ? { status: 'unverifiable-shallow', target: bodyShas[0]!.slice(0, 10) } : { status: 'none' };
  }

  const directSubjectShas = extractDirectSubjectShas(stripped);
  const directHit = checkAncestorCandidates(directSubjectShas, parentRef, resolver, commit, 'subject-sha');
  if (directHit) return directHit;

  const prCandidates = extractPrCandidates(stripped, effectiveBody, selfPr);
  let sawExplicitForeignPr = false;
  let unresolvedPrTarget: string | null = null;
  for (const cand of prCandidates) {
    if (cand.source === 'inferred' && sawExplicitForeignPr) break;
    const hit = resolver.findPriorByPr(parentRef, cand.ref, cand.repo);
    if (hit.status === 'error') return { status: 'error', reason: hit.reason };
    if (hit.status === 'found') {
      return { status: 'linked', revert: { shortSha: commit.shortSha, kind: 'subject-pr', target: `${cand.ref} (${hit.shortSha})`, subject: commit.subject } };
    }
    if (hit.status === 'foreign') {
      if (cand.source === 'explicit') sawExplicitForeignPr = true;
    } else if (unresolvedPrTarget === null) {
      unresolvedPrTarget = cand.ref;
    }
  }
  if (sawExplicitForeignPr) return { status: 'unlinked-revert', reason: 'foreign' };

  const fallbackShas = extractFallbackRevertShas(stripped, effectiveBody);
  const fallbackHit = checkAncestorCandidates(fallbackShas, parentRef, resolver, commit, 'subject-sha');
  if (fallbackHit) return fallbackHit;

  const quoted = stripped.match(QUOTED_REVERT_RE);
  if (quoted) {
    const hit = resolver.findPriorByTitle(parentRef, quoted[1]!);
    if (hit.status === 'error') return { status: 'error', reason: hit.reason };
    if (hit.status === 'found') {
      return { status: 'linked', revert: { shortSha: commit.shortSha, kind: 'subject-title', target: hit.shortSha, subject: commit.subject } };
    }
    if (hit.status === 'ambiguous') return { status: 'unlinked-revert', reason: 'ambiguous' };
  }

  const looseShas = extractLooseConventionalShas(stripped);
  const looseHit = checkAncestorCandidates(looseShas, parentRef, resolver, commit, 'subject-sha');
  if (looseHit) return looseHit;

  const unresolvedQuoted = quoted !== null ? quoted[1]! : null;
  if (isShallow && (bodyShas.length > 0 || directSubjectShas.length > 0 || unresolvedPrTarget !== null || fallbackShas.length > 0 || unresolvedQuoted !== null || looseShas.length > 0)) {
    const rawTarget =
      bodyShas[0]?.slice(0, 10) ?? directSubjectShas[0]?.slice(0, 10) ?? unresolvedPrTarget ?? fallbackShas[0]?.slice(0, 10) ?? unresolvedQuoted ?? looseShas[0]?.slice(0, 10) ?? 'unknown';
    return { status: 'unverifiable-shallow', target: sanitizeLineField(rawTarget, 40) };
  }
  return { status: 'none' };
}

function lowerBound(arr: readonly number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(arr: readonly number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid]! <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** O(n log n) earliest-index query for each settled touch finding the first subsequent touch within [ct, ct + 48h]. */
function findEarliestFollowUpIndices(commits: readonly SecondLookCommit[], settledShas: ReadonlySet<string>): Int32Array {
  const n = commits.length;
  const result = new Int32Array(n).fill(-1);
  if (n < 2) return result;
  const cts = [...new Set(commits.map((c) => c.ct))].sort((a, b) => a - b);
  let size = 1;
  while (size < cts.length) size <<= 1;
  const tree = new Int32Array(size * 2).fill(n);

  for (let i = n - 1; i >= 0; i--) {
    const prev = commits[i]!;
    const lo = lowerBound(cts, prev.ct);
    if (settledShas.has(prev.sha)) {
      const hi = upperBound(cts, prev.ct + FOLLOWUP_WINDOW_SECONDS);
      let l = lo + size;
      let r = hi + size;
      let best = n;
      while (l < r) {
        if (l & 1) { if (tree[l]! < best) best = tree[l]!; l++; }
        if (r & 1) { r--; if (tree[r]! < best) best = tree[r]!; }
        l >>>= 1;
        r >>>= 1;
      }
      if (best < n) result[i] = best;
    }
    let pos = lo + size;
    if (i < tree[pos]!) {
      tree[pos] = i;
      for (pos >>>= 1; pos > 0; pos >>>= 1) {
        const left = tree[pos << 1]!;
        const right = tree[(pos << 1) | 1]!;
        tree[pos] = left < right ? left : right;
      }
    }
  }
  return result;
}

function computeFollowUps(
  commits: readonly SecondLookCommit[],
  sinceEpoch: number,
  winEndSec: number,
  obsEndSec: number,
  anchoredToRefTip: boolean,
  excludedShas: ReadonlySet<string>,
): FollowUpReport {
  const cutoffSec = obsEndSec - FOLLOWUP_WINDOW_SECONDS;
  const eligible = commits.filter((c) => c.ct <= obsEndSec && !isPureReleaseCommit(c.subject) && !excludedShas.has(c.sha));
  const inWindow = eligible.filter((c) => c.ct >= sinceEpoch && c.ct <= winEndSec && c.files.some(isEligibleProductionFile));
  const settled = inWindow.filter((c) => c.ct <= cutoffSec);
  const unsettledCount = inWindow.length - settled.length;

  if (obsEndSec - sinceEpoch < FOLLOWUP_WINDOW_SECONDS) {
    return { status: 'unavailable', reason: `observation window < 48h; ${unsettledCount > 0 ? `${unsettledCount} unsettled` : '0 eligible commits'}` };
  }
  if (inWindow.length === 0) return { status: 'unavailable', reason: 'no eligible production commits in window' };
  if (settled.length === 0) {
    const suffix = anchoredToRefTip ? 'within 48h of ref tip' : 'within last 48h';
    return { status: 'unavailable', reason: `0 settled commits; ${unsettledCount} ${suffix}` };
  }

  const settledShas = new Set(settled.map((c) => c.sha));
  const touchesByFile = new Map<string, SecondLookCommit[]>();
  for (const commit of eligible) {
    const seen = new Set<string>();
    for (const f of commit.files) {
      if (!isEligibleProductionFile(f) || seen.has(f)) continue;
      seen.add(f);
      let list = touchesByFile.get(f);
      if (!list) { list = []; touchesByFile.set(f, list); }
      list.push(commit);
    }
  }

  const followedShas = new Set<string>();
  const fileSummaries = new Map<string, FollowUpFileSummary>();
  for (const [file, list] of touchesByFile) {
    const nextIndices = findEarliestFollowUpIndices(list, settledShas);
    for (let i = 0; i < list.length; i++) {
      const nextIdx = nextIndices[i]!;
      if (nextIdx === -1) continue;
      const prev = list[i]!;
      const next = list[nextIdx]!;
      const delta = next.ct - prev.ct;
      followedShas.add(prev.sha);
      const existing = fileSummaries.get(file);
      if (existing) existing.count++;
      else fileSummaries.set(file, { file, count: 1, sample: `${prev.shortSha}->${next.shortSha}(${(delta / 3600).toFixed(1)}h)` });
    }
  }

  const topFiles = [...fileSummaries.values()]
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.file.localeCompare(b.file) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)))
    .slice(0, MAX_FOLLOWUP_FILES);

  return { status: 'ok', followedCommits: followedShas.size, settledCommits: settled.length, unsettledCommits: unsettledCount, anchoredToRefTip, topFiles };
}

export function computeSecondLook(input: SecondLookInput): SecondLookResult {
  const { commits, sinceEpoch, untilEpoch, obsEpoch, minObsEpoch, refTipEpoch, isShallow, shallowBoundaryEpoch, shallowError, resolver } = input;
  if (shallowError) {
    return { reverts: { status: 'unavailable', reason: shallowError }, followups: { status: 'unavailable', reason: shallowError } };
  }
  if (isShallow && (shallowBoundaryEpoch === null || shallowBoundaryEpoch >= sinceEpoch)) {
    const reason = shallowBoundaryEpoch === null ? 'shallow history boundary unreadable' : 'shallow history cuts into window';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }

  const obsEndSec = obsEpoch !== undefined
    ? obsEpoch
    : minObsEpoch !== undefined
      ? Math.max(refTipEpoch, minObsEpoch)
      : refTipEpoch;
  const anchoredToRefTip = obsEpoch === undefined && minObsEpoch === undefined;
  const winEndSec = untilEpoch !== undefined ? Math.min(untilEpoch, obsEndSec) : obsEndSec;
  const lookaheadEndSec = Math.min(winEndSec + FOLLOWUP_WINDOW_SECONDS, obsEndSec);

  const linkedReverts: LinkedRevert[] = [];
  const excludedFromUnlabeled = new Set<string>();
  let revertUnavailableReason: string | null = null;
  let followupUnavailableReason: string | null = null;

  for (const commit of commits) {
    if (commit.ct < sinceEpoch || commit.ct > lookaheadEndSec) continue;
    const inWindow = commit.ct <= winEndSec;
    const affectsFollowUps = !isPureReleaseCommit(commit.subject) && commit.files.some(isEligibleProductionFile);
    const verdict = classifyLinkedRevert(commit, resolver, isShallow);
    if (verdict.status === 'linked') {
      excludedFromUnlabeled.add(commit.sha);
      if (inWindow) linkedReverts.push(verdict.revert);
    } else if (verdict.status === 'unlinked-revert') {
      excludedFromUnlabeled.add(commit.sha);
    } else if (verdict.status === 'error') {
      excludedFromUnlabeled.add(commit.sha);
      if (inWindow && revertUnavailableReason === null) revertUnavailableReason = verdict.reason;
      if (affectsFollowUps && followupUnavailableReason === null) followupUnavailableReason = verdict.reason;
    } else if (verdict.status === 'unverifiable-shallow') {
      excludedFromUnlabeled.add(commit.sha);
      const shallowReason = `shallow history; cannot verify revert target ${verdict.target}`;
      if (inWindow && revertUnavailableReason === null) revertUnavailableReason = shallowReason;
      if (affectsFollowUps && followupUnavailableReason === null) followupUnavailableReason = shallowReason;
    }
  }

  const reverts: RevertReport = revertUnavailableReason !== null
    ? { status: 'unavailable', reason: revertUnavailableReason }
    : { status: 'ok', reverts: linkedReverts };
  const followups: FollowUpReport = followupUnavailableReason !== null
    ? { status: 'unavailable', reason: followupUnavailableReason }
    : computeFollowUps(commits, sinceEpoch, winEndSec, obsEndSec, anchoredToRefTip, excludedFromUnlabeled);
  return { reverts, followups };
}

export function formatSecondLook(result: SecondLookResult): string[] {
  const lines: string[] = [];
  if (result.reverts.status === 'unavailable') {
    lines.push(`SECOND_LOOK_REVERTS: unavailable (${sanitizeLineField(result.reverts.reason, 120)})`);
  } else {
    const list = result.reverts.reverts;
    lines.push(`SECOND_LOOK_REVERTS: ${list.length}`);
    for (const r of list.slice(0, MAX_REVERT_LINES)) {
      lines.push(`SECOND_LOOK_REVERT: ${r.shortSha}|target=${sanitizeLineField(r.target, 48).replace(/\|/g, '/')}|${sanitizeLineField(r.subject, 120)}`);
    }
    if (list.length > MAX_REVERT_LINES) lines.push(`SECOND_LOOK_REVERT_LIST_TRUNCATED: showing ${MAX_REVERT_LINES} of ${list.length}`);
  }

  if (result.followups.status === 'unavailable') {
    lines.push(`SECOND_LOOK_FOLLOWUPS_48H: unavailable (${sanitizeLineField(result.followups.reason, 120)})`);
  } else {
    const { followedCommits, settledCommits, unsettledCommits, anchoredToRefTip, topFiles } = result.followups;
    const pct = Math.round((followedCommits * 100) / settledCommits);
    const anchorNote = anchoredToRefTip && unsettledCommits > 0 ? ' within 48h of ref tip' : '';
    lines.push(`SECOND_LOOK_FOLLOWUPS_48H: ${followedCommits}/${settledCommits} (${pct}%) settled commits (unsettled=${unsettledCommits}${anchorNote}; clues only, not defects)`);
    for (const f of topFiles) {
      lines.push(`SECOND_LOOK_FOLLOWUP_FILE: ${f.count}|${sanitizeLineField(f.file, 160).replace(/\|/g, '/')}|${f.sample}`);
    }
  }
  return lines;
}

function classifyGitRuntimeError(r: { error?: Error; signal: NodeJS.Signals | null; status: number | null }): string | null {
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    return code === 'ETIMEDOUT' ? 'git lookup timed out' : `git error (${code ?? r.error.message})`;
  }
  if (r.signal) return `git terminated by ${r.signal}`;
  if (r.status === null) return 'git output incomplete';
  return null;
}

function gitSync(cwd: string, args: string[], timeoutMs: number = GIT_TIMEOUT_MS): GitResult {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf-8', maxBuffer: GIT_MAX_BUFFER, timeout: Math.max(500, timeoutMs),
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', runtimeError: classifyGitRuntimeError(r) };
}

function gitSyncRaw(cwd: string, args: string[], timeoutMs: number = GIT_TIMEOUT_MS): GitRawResult {
  const r = spawnSync('git', args, {
    cwd, maxBuffer: GIT_MAX_BUFFER, timeout: Math.max(500, timeoutMs),
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
  const stdout = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.alloc(0);
  const stderr = Buffer.isBuffer(r.stderr) ? UTF8_LOSSY.decode(r.stderr) : '';
  return { status: r.status, stdout, stderr, runtimeError: classifyGitRuntimeError(r) };
}

function loadGitCommits(cwd: string, ref: string, sinceEpoch: number, upperBoundEpoch?: number): SecondLookCommit[] | null {
  const marker = `__GSL_${crypto.randomBytes(8).toString('hex')}__`;
  const buildArgs = (includeSinceAsFilter: boolean) => [
    '-c', 'core.quotePath=false', '-c', 'log.showSignature=false',
    'log', ref, '--first-parent', '-m', '--name-only', '-z',
    ...(includeSinceAsFilter ? [`--since-as-filter=@${sinceEpoch}`] : []),
    ...(upperBoundEpoch !== undefined ? [`--until=@${upperBoundEpoch}`] : []),
    `--format=${marker}%x00%H%x00%h%x00%ct%x00%P%x00%s%x00%b`,
  ];
  let r = gitSyncRaw(cwd, buildArgs(true));
  let filteredLocally = false;
  if (!r.runtimeError && r.status !== 0 && /unrecognized|unknown option/i.test(r.stderr)) {
    r = gitSyncRaw(cwd, buildArgs(false));
    filteredLocally = true;
  }
  if (r.runtimeError || r.status !== 0) return null;
  const commits = parseNameOnlyZCommits(r.stdout, marker);
  return filteredLocally ? commits.filter((c) => c.ct >= sinceEpoch) : commits;
}

function parsePriorLogEntries(stdout: string): PriorLogEntry[] {
  const fields = stdout.split('\x00');
  const entries: PriorLogEntry[] = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const shortSha = fields[i]!;
    if (!shortSha) continue;
    const parentsStr = fields[i + 1]!.trim();
    entries.push({ shortSha, parentCount: parentsStr ? parentsStr.split(/\s+/).length : 0, subject: fields[i + 2]!, body: fields[i + 3]! });
  }
  return entries;
}

export function resolveUniqueTitleMatch(entries: readonly PriorLogEntry[], quotedTitle: string, truncated: boolean): PriorLookupOutcome {
  let matchedShortSha: string | null = null;
  for (const e of entries) {
    if (!matchesTitleLandingIdentity(e.subject, e.body, e.parentCount, quotedTitle)) continue;
    if (matchedShortSha === null) matchedShortSha = e.shortSha;
    else return { status: 'ambiguous' };
  }
  if (truncated) return { status: 'error', reason: 'title lookup exceeded scan limit' };
  return matchedShortSha !== null ? { status: 'found', shortSha: matchedShortSha } : { status: 'miss' };
}

function makeGitResolver(cwd: string, budgetMs: number = LOOKUP_BUDGET_MS): TargetResolver {
  const deadlineMs = Date.now() + budgetMs;
  const remotesRes = gitSync(cwd, ['remote', '-v'], 5_000);
  const localSlugs = remotesRes.status === 0 && !remotesRes.runtimeError
    ? parseConfiguredRemoteSlugs(remotesRes.stdout)
    : new Set<string>();
  const ancCache = new Map<string, AncestorOutcome>();
  const prCache = new Map<string, PriorLookupOutcome>();
  const titleCache = new Map<string, PriorLookupOutcome>();
  const remainingMs = () => deadlineMs - Date.now();

  return {
    isAncestor(targetSha: string, parentRef: string): AncestorOutcome {
      const key = `${parentRef}|${targetSha.toLowerCase()}`;
      const cached = ancCache.get(key);
      if (cached) return cached;
      const rem = remainingMs();
      if (rem <= 0) return { status: 'error', reason: 'revert lookup budget exceeded' };
      const r = gitSync(cwd, ['merge-base', '--is-ancestor', targetSha, parentRef], rem);
      let outcome: AncestorOutcome;
      if (r.runtimeError) outcome = { status: 'error', reason: r.runtimeError };
      else if (r.status === 0) outcome = { status: 'yes' };
      else if (r.status === 1 || /not a valid (?:commit|object) name|bad object/i.test(r.stderr)) outcome = { status: 'no' };
      else outcome = { status: 'error', reason: `git merge-base failed (exit ${r.status})` };
      ancCache.set(key, outcome);
      return outcome;
    },

    findPriorByPr(parentRef: string, prRef: string, repoQualifier?: string): PriorLookupOutcome {
      if (repoQualifier && localSlugs.size > 0 && !localSlugs.has(repoQualifier.toLowerCase())) return { status: 'foreign' };
      const requireExplicitRepo = Boolean(repoQualifier) && localSlugs.size === 0;
      const key = `${parentRef}|${prRef}|${(repoQualifier ?? '').toLowerCase()}`;
      const cached = prCache.get(key);
      if (cached) return cached;
      const rem = remainingMs();
      if (rem <= 0) return { status: 'error', reason: 'revert lookup budget exceeded' };
      const escaped = prRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const grepPattern = `\\(${escaped}\\)$|^Merge pull request ${escaped}([^0-9]|$)|Merge branch .*${escaped}([^0-9]|$)|See merge request .*${escaped}([^0-9]|$)`;
      const r = gitSync(cwd, ['-c', 'log.showSignature=false', 'log', parentRef, '--first-parent', '-E', '-i', `--grep=${grepPattern}`, '-z', '--format=%h%x00%P%x00%s%x00%b', '-n', '200'], rem);
      let outcome: PriorLookupOutcome = { status: 'miss' };
      if (r.runtimeError || r.status !== 0) outcome = { status: 'error', reason: r.runtimeError ?? `git log failed (exit ${r.status})` };
      else {
        let sawConflict = false;
        for (const e of parsePriorLogEntries(r.stdout)) {
          const hit = matchPrLanding(e.subject, e.body, e.parentCount, prRef, repoQualifier, requireExplicitRepo);
          if (hit === 'match') { outcome = { status: 'found', shortSha: e.shortSha }; break; }
          if (hit === 'conflict') sawConflict = true;
        }
        if (outcome.status === 'miss' && (sawConflict || requireExplicitRepo)) outcome = { status: 'foreign' };
      }
      prCache.set(key, outcome);
      return outcome;
    },

    findPriorByTitle(parentRef: string, quotedTitle: string): PriorLookupOutcome {
      const targetNorm = normalizeSubjectForTitleMatch(quotedTitle);
      const coreTitle = stripVersionPrefix(quotedTitle).replace(/\s+\([#!]\d+\)\s*$/, '').trim();
      if (!targetNorm || !coreTitle) return { status: 'miss' };
      const key = `${parentRef}|${quotedTitle.trim().toLowerCase()}`;
      const cached = titleCache.get(key);
      if (cached) return cached;
      const rem = remainingMs();
      if (rem <= 0) return { status: 'error', reason: 'revert lookup budget exceeded' };
      const r = gitSync(cwd, ['-c', 'log.showSignature=false', 'log', parentRef, '--first-parent', '--fixed-strings', '-i', `--grep=${coreTitle}`, '-z', '--format=%h%x00%P%x00%s%x00%b', '-n', String(MAX_TITLE_SCAN + 1)], rem);
      let outcome: PriorLookupOutcome;
      if (r.runtimeError || r.status !== 0) outcome = { status: 'error', reason: r.runtimeError ?? `git log failed (exit ${r.status})` };
      else {
        const entries = parsePriorLogEntries(r.stdout);
        outcome = resolveUniqueTitleMatch(entries.slice(0, MAX_TITLE_SCAN), quotedTitle, entries.length > MAX_TITLE_SCAN);
      }
      titleCache.set(key, outcome);
      return outcome;
    },
  };
}

function readShallowState(cwd: string, ref: string): { isShallow: boolean; shallowBoundaryEpoch: number | null; shallowError: string | null } {
  const unreadable = { isShallow: true, shallowBoundaryEpoch: null, shallowError: 'shallow history boundary unreadable' };
  const shallowRes = gitSync(cwd, ['rev-parse', '--is-shallow-repository']);
  if (shallowRes.runtimeError || shallowRes.status !== 0) {
    return { isShallow: false, shallowBoundaryEpoch: null, shallowError: shallowRes.runtimeError ?? 'could not check shallow history' };
  }
  if (shallowRes.stdout.trim() !== 'true') return { isShallow: false, shallowBoundaryEpoch: null, shallowError: null };
  const pathRes = gitSync(cwd, ['rev-parse', '--git-path', 'shallow']);
  if (pathRes.runtimeError || pathRes.status !== 0) return unreadable;
  const shallowFile = path.resolve(cwd, pathRes.stdout.trim());
  if (!fs.existsSync(shallowFile)) return unreadable;
  let graftSet: Set<string>;
  try { graftSet = new Set(fs.readFileSync(shallowFile, 'utf-8').split('\n').map((s) => s.trim()).filter(Boolean)); } catch { return unreadable; }
  if (graftSet.size === 0) return unreadable;
  const rootsRes = gitSync(cwd, ['-c', 'log.showSignature=false', 'log', ref, '--max-parents=0', '--format=%H%x00%ct']);
  if (rootsRes.runtimeError || rootsRes.status !== 0) return unreadable;
  let newestGraft: number | null = null;
  for (const line of rootsRes.stdout.split('\n')) {
    const idx = line.indexOf('\x00');
    if (idx === -1) continue;
    const sha = line.slice(0, idx);
    if (!graftSet.has(sha)) continue;
    const ct = Number(line.slice(idx + 1).trim());
    if (Number.isFinite(ct) && (newestGraft === null || ct > newestGraft)) newestGraft = ct;
  }
  return { isShallow: newestGraft !== null, shallowBoundaryEpoch: newestGraft, shallowError: null };
}

export function runSecondLookOnRepo(options: { cwd: string; ref: string; sinceEpoch: number; untilEpoch?: number; obsEpoch?: number; minObsEpoch?: number }): SecondLookResult {
  if (!options.ref || options.ref.startsWith('-')) {
    const reason = 'invalid git ref';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }
  const tipRes = gitSync(options.cwd, ['-c', 'log.showSignature=false', 'log', '-1', '--format=%ct', options.ref]);
  if (tipRes.runtimeError || tipRes.status !== 0 || !tipRes.stdout.trim()) {
    const reason = tipRes.runtimeError ?? 'no commits on ref';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }
  const refTipEpoch = Number(tipRes.stdout.trim());
  if (!Number.isFinite(refTipEpoch)) {
    const reason = 'could not read ref timestamp';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }
  const untilUpper = options.untilEpoch !== undefined ? options.untilEpoch + FOLLOWUP_WINDOW_SECONDS : undefined;
  const fetchUpper = untilUpper !== undefined && options.obsEpoch !== undefined
    ? Math.min(untilUpper, options.obsEpoch)
    : untilUpper ?? options.obsEpoch;
  const commits = loadGitCommits(options.cwd, options.ref, options.sinceEpoch, fetchUpper);
  if (commits === null) {
    const reason = 'git log failed or output exceeded buffer';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }
  const { isShallow, shallowBoundaryEpoch, shallowError } = readShallowState(options.cwd, options.ref);
  return computeSecondLook({
    commits, sinceEpoch: options.sinceEpoch, untilEpoch: options.untilEpoch, obsEpoch: options.obsEpoch, minObsEpoch: options.minObsEpoch,
    refTipEpoch, isShallow, shallowBoundaryEpoch, shallowError, resolver: makeGitResolver(options.cwd),
  });
}

function main(argv: string[]): number {
  let ref = 'HEAD';
  let sinceEpochStr = '';
  let untilEpochStr = '';
  let obsEpochStr = '';
  let minObsEpochStr = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ref') ref = argv[++i] ?? 'HEAD';
    else if (argv[i] === '--since-epoch') sinceEpochStr = argv[++i] ?? '';
    else if (argv[i] === '--until-epoch') untilEpochStr = argv[++i] ?? '';
    else if (argv[i] === '--obs-epoch') obsEpochStr = argv[++i] ?? '';
    else if (argv[i] === '--min-obs-epoch') minObsEpochStr = argv[++i] ?? '';
  }
  const sinceEpoch = Number(sinceEpochStr);
  const untilEpoch = untilEpochStr ? Number(untilEpochStr) : undefined;
  const obsEpoch = obsEpochStr ? Number(obsEpochStr) : undefined;
  const minObsEpoch = minObsEpochStr ? Number(minObsEpochStr) : undefined;
  if (
    !sinceEpochStr || !Number.isFinite(sinceEpoch) ||
    (untilEpoch !== undefined && !Number.isFinite(untilEpoch)) ||
    (obsEpoch !== undefined && !Number.isFinite(obsEpoch)) ||
    (minObsEpoch !== undefined && !Number.isFinite(minObsEpoch))
  ) {
    const reason = 'window bounds did not resolve';
    for (const line of formatSecondLook({ reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } })) {
      process.stdout.write(`${line}\n`);
    }
    return 0;
  }
  const result = runSecondLookOnRepo({ cwd: process.cwd(), ref, sinceEpoch, untilEpoch, obsEpoch, minObsEpoch });
  for (const line of formatSecondLook(result)) process.stdout.write(`${line}\n`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
