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
 * CLI (bin/gstack-retro-metrics): --ref <ref> --since-epoch <s> [--until-epoch <s>] [--obs-epoch <s>]
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyPath, REVERT_BODY_RE, REVERT_SUBJECT_RE } from './bug-mine-classify';
import { spawnSync } from './spawn-sync';

export const FOLLOWUP_WINDOW_SECONDS = 48 * 3600;
export const MAX_REVERT_LINES = 20;
export const MAX_FOLLOWUP_FILES = 5;

const VERSION_PREFIX_RE = /^v[0-9][0-9.]*\s+/;
const PURE_RELEASE_RE =
  /^(?:v?\d+\.\d+\.\d+(?:\.\d+)?(?:\s+release\b|\s*$|\s*\([#!]\d+\)\s*$)|bump version\b|release\s+v?\d+\.\d+|chore\(release\):|chore:\s*(?:release\b|stamp\b|bump\s+(?:version\b|v?\d+\.\d+)))/i;
const GH_REVERTS_PR_RE = /\breverts\s+(?:([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+))?([#!])(\d+)\b/gi;
const DIRECT_REVERT_PR_RE = /^revert\s+(?:(?:pr|mr)\s+)?(?:([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+))?([#!])(\d+)\b/i;
const PR_REF_RE = /(?:^|[\s(\[-])(?:([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+))?([#!])(\d+)(?![0-9])/g;
const QUOTED_REVERT_RE = /^revert\s+"(.+?)"(?:\s+\([#!]\d+\))?\s*$/i;
const CONVENTIONAL_REVERT_RE = /^revert(?:\([^)]+\))?!?:\s/i;
const DIRECT_REVERT_SHA_RE = /^revert\s+(?:commit\s+)?([0-9a-f]{7,40})\b/i;
const CONTEXT_SHA_RE = /\b(?:commit|reverts?)\s+([0-9a-f]{7,40})\b/gi;
const HEX_SHA_RE = /\b([0-9a-f]{7,40})\b/gi;
const GENERATED_DIR_RE =
  /(^|\/)(\.build|build|dist|out|target|vendor|node_modules|DerivedData|\.next|\.nuxt|__pycache__|coverage)\//;
const VERSION_META_FILES = new Set(['VERSION', 'package.json']);
const GIT_TIMEOUT_MS = 30_000;
const LOOKUP_BUDGET_MS = 15_000;
const MAX_PR_CANDIDATES = 15;
const MAX_SHA_CANDIDATES = 15;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export interface SecondLookCommit {
  sha: string; shortSha: string; ct: number; parentCount: number;
  subject: string; body: string; files: string[];
}
export type AncestorOutcome = { status: 'yes' } | { status: 'no' } | { status: 'error'; reason: string };
export type PriorLookupOutcome = { status: 'found'; shortSha: string } | { status: 'miss' } | { status: 'error'; reason: string };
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
  commits: readonly SecondLookCommit[]; sinceEpoch: number; untilEpoch?: number; obsEpoch?: number;
  refTipEpoch: number; isShallow: boolean; shallowBoundaryEpoch: number | null;
  shallowError?: string | null; resolver: TargetResolver;
}
export type RevertVerdict =
  | { status: 'linked'; revert: LinkedRevert }
  | { status: 'unverifiable-shallow'; target: string }
  | { status: 'error'; reason: string }
  | { status: 'none' };

interface PrCandidate { ref: string; repo?: string; }
interface GitResult { status: number | null; stdout: string; stderr: string; runtimeError: string | null; }

export function stripVersionPrefix(subject: string): string {
  return subject.replace(VERSION_PREFIX_RE, '');
}
function normalizeSubjectForTitleMatch(subject: string): string {
  return stripVersionPrefix(subject).replace(/\s+\([#!]\d+\)\s*$/, '').trim().toLowerCase();
}
function trailingPrRef(subject: string): string | null {
  const m = subject.match(/\(([#!]\d+)\)\s*$/);
  return m ? m[1]! : null;
}
function stripSquashBullets(body: string): string {
  const top: string[] = [];
  for (const line of body.split('\n')) { if (/^\*\s+/.test(line)) break; top.push(line); }
  return top.join('\n');
}
export function isEligibleProductionFile(filePath: string): boolean {
  if (!filePath || GENERATED_DIR_RE.test(filePath) || VERSION_META_FILES.has(filePath)) return false;
  return classifyPath(filePath) === 'production';
}
export function isPureReleaseCommit(subject: string): boolean {
  return PURE_RELEASE_RE.test(subject.trim());
}
export function parseOriginRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const ssh = trimmed.match(/^[^@]+@[^:]+:([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)$/);
  if (ssh) return ssh[1]!.toLowerCase();
  const url = trimmed.match(/^[a-z]+:\/\/[^/]+\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)$/i);
  return url ? url[1]!.toLowerCase() : null;
}
export function matchesPrLandingIdentity(subject: string, body: string, parentCount: number, prRef: string): boolean {
  const escaped = prRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const trimmed = subject.trim();
  if (new RegExp(`\\(${escaped}\\)$`).test(trimmed)) return true;
  if (new RegExp(`^Merge pull request ${escaped}(?![0-9])`).test(trimmed)) return true;
  if (new RegExp(`^Merge branch .*${escaped}(?![0-9])`).test(trimmed)) return true;
  return (parentCount > 1 || /^Merge\s/i.test(trimmed)) &&
    new RegExp(`See merge request [^\\s]*${escaped}(?![0-9])`, 'i').test(body);
}

function extractBodyRevertShas(text: string): string[] {
  const shas: string[] = [];
  for (const m of text.matchAll(new RegExp(REVERT_BODY_RE.source, 'gi'))) {
    const shaMatch = m[0].match(/([0-9a-f]{7,64})$/i);
    if (shaMatch) shas.push(shaMatch[1]!);
  }
  return shas;
}

function extractSubjectAndBodyShas(strippedSubject: string, body: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (sha: string) => {
    const lower = sha.toLowerCase();
    if (seen.has(lower) || out.length >= MAX_SHA_CANDIDATES) return;
    seen.add(lower);
    out.push(sha);
  };
  const direct = strippedSubject.match(DIRECT_REVERT_SHA_RE);
  if (direct) add(direct[1]!);
  const combined = `${strippedSubject}\n${body}`;
  for (const m of combined.matchAll(CONTEXT_SHA_RE)) add(m[1]!);
  if (CONVENTIONAL_REVERT_RE.test(strippedSubject)) {
    for (const m of combined.matchAll(HEX_SHA_RE)) {
      if (/[0-9]/.test(m[1]!) && /[a-f]/i.test(m[1]!)) add(m[1]!);
    }
  }
  return out;
}

function extractPrCandidates(subject: string, strippedSubject: string, body: string): PrCandidate[] {
  const selfPr = trailingPrRef(subject);
  const out: PrCandidate[] = [];
  const seen = new Set<string>();
  const add = (ref: string, repo?: string) => {
    const key = `${(repo ?? '').toLowerCase()}|${ref}`;
    if (seen.has(key) || out.length >= MAX_PR_CANDIDATES) return;
    seen.add(key);
    out.push(repo ? { ref, repo } : { ref });
  };
  const direct = strippedSubject.match(DIRECT_REVERT_PR_RE);
  if (direct) add(`${direct[2]}${direct[3]}`, direct[1] || undefined);
  for (const m of body.matchAll(GH_REVERTS_PR_RE)) add(`${m[2]}${m[3]}`, m[1] || undefined);
  if (CONVENTIONAL_REVERT_RE.test(strippedSubject) || QUOTED_REVERT_RE.test(strippedSubject)) {
    for (const m of `${strippedSubject}\n${body}`.matchAll(PR_REF_RE)) {
      const ref = `${m[2]}${m[3]}`;
      if (ref !== selfPr) add(ref, m[1] || undefined);
    }
  }
  return out;
}

function sanitizeLineField(text: string, maxLen: number): string {
  const cleaned = text.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function classifyLinkedRevert(commit: SecondLookCommit, resolver: TargetResolver, isShallow: boolean): RevertVerdict {
  if (commit.parentCount === 0) return { status: 'none' };
  const parentRef = `${commit.sha}^1`;
  const stripped = stripVersionPrefix(commit.subject.trim());
  const subjIsRevert = REVERT_SUBJECT_RE.test(stripped);
  const bodyShas = extractBodyRevertShas(subjIsRevert ? commit.body : stripSquashBullets(commit.body));

  for (const sha of bodyShas) {
    const anc = resolver.isAncestor(sha, parentRef);
    if (anc.status === 'error') return { status: 'error', reason: anc.reason };
    if (anc.status === 'yes') {
      return { status: 'linked', revert: { shortSha: commit.shortSha, kind: 'body-sha', target: sha.slice(0, 10), subject: commit.subject } };
    }
  }
  if (!subjIsRevert) {
    return isShallow && bodyShas.length > 0 ? { status: 'unverifiable-shallow', target: bodyShas[0]!.slice(0, 10) } : { status: 'none' };
  }

  const prCandidates = extractPrCandidates(commit.subject, stripped, commit.body);
  for (const cand of prCandidates) {
    const hit = resolver.findPriorByPr(parentRef, cand.ref, cand.repo);
    if (hit.status === 'error') return { status: 'error', reason: hit.reason };
    if (hit.status === 'found') {
      return { status: 'linked', revert: { shortSha: commit.shortSha, kind: 'subject-pr', target: `${cand.ref} (${hit.shortSha})`, subject: commit.subject } };
    }
  }

  const quoted = stripped.match(QUOTED_REVERT_RE);
  if (quoted) {
    const hit = resolver.findPriorByTitle(parentRef, quoted[1]!);
    if (hit.status === 'error') return { status: 'error', reason: hit.reason };
    if (hit.status === 'found') {
      return { status: 'linked', revert: { shortSha: commit.shortSha, kind: 'subject-title', target: hit.shortSha, subject: commit.subject } };
    }
  }

  const explicitShas = extractSubjectAndBodyShas(stripped, commit.body);
  for (const candidateSha of explicitShas) {
    const anc = resolver.isAncestor(candidateSha, parentRef);
    if (anc.status === 'error') return { status: 'error', reason: anc.reason };
    if (anc.status === 'yes') {
      return { status: 'linked', revert: { shortSha: commit.shortSha, kind: 'subject-sha', target: candidateSha.slice(0, 10), subject: commit.subject } };
    }
  }

  if (isShallow && (bodyShas.length > 0 || prCandidates.length > 0 || quoted !== null || explicitShas.length > 0)) {
    const rawTarget = bodyShas[0]?.slice(0, 10) ?? prCandidates[0]?.ref ?? quoted?.[1] ?? explicitShas[0]?.slice(0, 10) ?? 'unknown';
    return { status: 'unverifiable-shallow', target: sanitizeLineField(rawTarget, 40) };
  }
  return { status: 'none' };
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
  const eligible = commits.filter((c) => !isPureReleaseCommit(c.subject) && !excludedShas.has(c.sha));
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
  const touchesByFile = new Map<string, Array<{ commit: SecondLookCommit; order: number }>>();
  eligible.forEach((commit, order) => {
    const seen = new Set<string>();
    for (const f of commit.files) {
      if (!isEligibleProductionFile(f) || seen.has(f)) continue;
      seen.add(f);
      let list = touchesByFile.get(f);
      if (!list) { list = []; touchesByFile.set(f, list); }
      list.push({ commit, order });
    }
  });

  const followedShas = new Set<string>();
  const fileSummaries = new Map<string, FollowUpFileSummary>();
  for (const [file, list] of touchesByFile) {
    list.sort((a, b) => (a.commit.ct !== b.commit.ct ? a.commit.ct - b.commit.ct : a.order - b.order));
    for (let i = 0; i < list.length - 1; i++) {
      const prev = list[i]!.commit;
      const next = list[i + 1]!.commit;
      if (!settledShas.has(prev.sha)) continue;
      const delta = next.ct - prev.ct;
      if (delta >= 0 && delta <= FOLLOWUP_WINDOW_SECONDS) {
        followedShas.add(prev.sha);
        const existing = fileSummaries.get(file);
        if (existing) existing.count++;
        else fileSummaries.set(file, { file, count: 1, sample: `${prev.shortSha}->${next.shortSha}(${(delta / 3600).toFixed(1)}h)` });
      }
    }
  }

  const topFiles = [...fileSummaries.values()]
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.file.localeCompare(b.file)))
    .slice(0, MAX_FOLLOWUP_FILES);

  return { status: 'ok', followedCommits: followedShas.size, settledCommits: settled.length, unsettledCommits: unsettledCount, anchoredToRefTip, topFiles };
}

export function computeSecondLook(input: SecondLookInput): SecondLookResult {
  const { commits, sinceEpoch, untilEpoch, obsEpoch, refTipEpoch, isShallow, shallowBoundaryEpoch, shallowError, resolver } = input;
  if (shallowError) {
    return { reverts: { status: 'unavailable', reason: shallowError }, followups: { status: 'unavailable', reason: shallowError } };
  }
  if (isShallow && (shallowBoundaryEpoch === null || shallowBoundaryEpoch >= sinceEpoch)) {
    const reason = shallowBoundaryEpoch === null ? 'shallow history boundary unreadable' : 'shallow history cuts into window';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }

  const obsEndSec = obsEpoch !== undefined ? Math.max(obsEpoch, refTipEpoch) : refTipEpoch;
  const anchoredToRefTip = obsEpoch === undefined;
  const winEndSec = untilEpoch !== undefined ? Math.min(untilEpoch, obsEndSec) : obsEndSec;

  const linkedReverts: LinkedRevert[] = [];
  const excludedFromUnlabeled = new Set<string>();
  let revertUnavailableReason: string | null = null;

  for (const commit of commits) {
    if (commit.ct < sinceEpoch || commit.ct > winEndSec + FOLLOWUP_WINDOW_SECONDS) continue;
    const inWindow = commit.ct <= winEndSec;
    const verdict = classifyLinkedRevert(commit, resolver, isShallow);
    if (verdict.status === 'linked') {
      excludedFromUnlabeled.add(commit.sha);
      if (inWindow) linkedReverts.push(verdict.revert);
    } else if (verdict.status === 'error') {
      excludedFromUnlabeled.add(commit.sha);
      if (revertUnavailableReason === null) revertUnavailableReason = verdict.reason;
    } else if (verdict.status === 'unverifiable-shallow') {
      excludedFromUnlabeled.add(commit.sha);
      if (inWindow && revertUnavailableReason === null) {
        revertUnavailableReason = `shallow history; cannot verify revert target ${verdict.target}`;
      }
    }
  }

  const reverts: RevertReport = revertUnavailableReason !== null
    ? { status: 'unavailable', reason: revertUnavailableReason }
    : { status: 'ok', reverts: linkedReverts };
  const followups = computeFollowUps(commits, sinceEpoch, winEndSec, obsEndSec, anchoredToRefTip, excludedFromUnlabeled);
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

function gitSync(cwd: string, args: string[], timeoutMs: number = GIT_TIMEOUT_MS): GitResult {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf-8', maxBuffer: GIT_MAX_BUFFER, timeout: Math.max(500, timeoutMs),
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
  let runtimeError: string | null = null;
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    runtimeError = code === 'ETIMEDOUT' ? 'git lookup timed out' : `git error (${code ?? r.error.message})`;
  } else if (r.signal) runtimeError = `git terminated by ${r.signal}`;
  else if (r.status === null) runtimeError = 'git output incomplete';
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', runtimeError };
}

export function parseNameOnlyZCommits(raw: string): SecondLookCommit[] {
  const commits: SecondLookCommit[] = [];
  for (const rec of raw.split('\x1e')) {
    if (!rec) continue;
    const sepIdx = rec.indexOf('\x1d');
    const meta = sepIdx === -1 ? rec : rec.slice(0, sepIdx);
    const filesPart = sepIdx === -1 ? '' : rec.slice(sepIdx + 1);
    const [sha, shortSha, ctStr, parentsStr = '', subject = '', body = ''] = meta.split('\x1f');
    if (!sha || !shortSha) continue;
    const ct = Number(ctStr);
    if (!Number.isFinite(ct)) continue;
    const parentCount = parentsStr.trim() ? parentsStr.trim().split(/\s+/).length : 0;
    const files: string[] = [];
    if (filesPart) {
      let tail = filesPart.startsWith('\x00') ? filesPart.slice(1) : filesPart;
      if (tail.startsWith('\n')) tail = tail.slice(1);
      for (const entry of tail.split('\x00')) { if (entry.length > 0) files.push(entry); }
    }
    commits.push({ sha, shortSha, ct, parentCount, subject: subject.trim(), body: body.trim(), files });
  }
  return commits.reverse();
}

function loadGitCommits(cwd: string, ref: string, sinceEpoch: number, untilEpoch?: number): SecondLookCommit[] | null {
  const args = [
    '-c', 'core.quotePath=false', 'log', ref, '--first-parent', '-m', '--name-only', '-z',
    `--since=@${sinceEpoch}`, '--format=%x1e%H%x1f%h%x1f%ct%x1f%P%x1f%s%x1f%b%x1d',
  ];
  if (untilEpoch !== undefined) args.splice(9, 0, `--until=@${untilEpoch + FOLLOWUP_WINDOW_SECONDS}`);
  const r = gitSync(cwd, args);
  return r.runtimeError || r.status !== 0 ? null : parseNameOnlyZCommits(r.stdout);
}

function makeGitResolver(cwd: string, budgetMs: number = LOOKUP_BUDGET_MS): TargetResolver {
  const deadlineMs = Date.now() + budgetMs;
  const originRes = gitSync(cwd, ['remote', 'get-url', 'origin'], 5_000);
  const originSlug = originRes.status === 0 && !originRes.runtimeError ? parseOriginRepoSlug(originRes.stdout) : null;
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
      if (repoQualifier && originSlug && repoQualifier.toLowerCase() !== originSlug) return { status: 'miss' };
      const key = `${parentRef}|${prRef}|${(repoQualifier ?? '').toLowerCase()}`;
      const cached = prCache.get(key);
      if (cached) return cached;
      const rem = remainingMs();
      if (rem <= 0) return { status: 'error', reason: 'revert lookup budget exceeded' };
      const escaped = prRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const grepPattern = `\\(${escaped}\\)$|^Merge pull request ${escaped}([^0-9]|$)|Merge branch .*${escaped}([^0-9]|$)|See merge request .*${escaped}([^0-9]|$)`;
      const r = gitSync(cwd, ['log', parentRef, '--first-parent', '-E', `--grep=${grepPattern}`, '--format=%x1e%h%x1f%P%x1f%s%x1f%b', '-n', '200'], rem);
      let outcome: PriorLookupOutcome = { status: 'miss' };
      if (r.runtimeError || r.status !== 0) {
        outcome = { status: 'error', reason: r.runtimeError ?? `git log failed (exit ${r.status})` };
      } else {
        for (const rec of r.stdout.split('\x1e')) {
          if (!rec) continue;
          const [shortSha = '', parentsStr = '', subject = '', body = ''] = rec.split('\x1f');
          const parentCount = parentsStr.trim() ? parentsStr.trim().split(/\s+/).length : 0;
          if (shortSha && matchesPrLandingIdentity(subject, body, parentCount, prRef)) {
            outcome = { status: 'found', shortSha };
            break;
          }
        }
      }
      prCache.set(key, outcome);
      return outcome;
    },

    findPriorByTitle(parentRef: string, quotedTitle: string): PriorLookupOutcome {
      const targetNorm = normalizeSubjectForTitleMatch(quotedTitle);
      if (!targetNorm) return { status: 'miss' };
      const key = `${parentRef}|${targetNorm}`;
      const cached = titleCache.get(key);
      if (cached) return cached;
      const rem = remainingMs();
      if (rem <= 0) return { status: 'error', reason: 'revert lookup budget exceeded' };
      const r = gitSync(cwd, ['log', parentRef, '--first-parent', '--fixed-strings', `--grep=${quotedTitle}`, '--format=%h%x1f%s', '-n', '100'], rem);
      let outcome: PriorLookupOutcome = { status: 'miss' };
      if (r.runtimeError || r.status !== 0) {
        outcome = { status: 'error', reason: r.runtimeError ?? `git log failed (exit ${r.status})` };
      } else {
        for (const line of r.stdout.split('\n')) {
          const idx = line.indexOf('\x1f');
          if (idx !== -1 && normalizeSubjectForTitleMatch(line.slice(idx + 1)) === targetNorm) {
            outcome = { status: 'found', shortSha: line.slice(0, idx) };
            break;
          }
        }
      }
      titleCache.set(key, outcome);
      return outcome;
    },
  };
}

function readShallowState(cwd: string, ref: string): { isShallow: boolean; shallowBoundaryEpoch: number | null; shallowError: string | null } {
  const shallowRes = gitSync(cwd, ['rev-parse', '--is-shallow-repository']);
  if (shallowRes.runtimeError || shallowRes.status !== 0) {
    return { isShallow: false, shallowBoundaryEpoch: null, shallowError: shallowRes.runtimeError ?? 'could not check shallow history' };
  }
  if (shallowRes.stdout.trim() !== 'true') return { isShallow: false, shallowBoundaryEpoch: null, shallowError: null };
  const pathRes = gitSync(cwd, ['rev-parse', '--git-path', 'shallow']);
  if (pathRes.runtimeError || pathRes.status !== 0) {
    return { isShallow: true, shallowBoundaryEpoch: null, shallowError: 'shallow history boundary unreadable' };
  }
  const shallowFile = path.resolve(cwd, pathRes.stdout.trim());
  if (!fs.existsSync(shallowFile)) {
    return { isShallow: true, shallowBoundaryEpoch: null, shallowError: 'shallow history boundary unreadable' };
  }
  let grafts: string[];
  try {
    grafts = fs.readFileSync(shallowFile, 'utf-8').split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    return { isShallow: true, shallowBoundaryEpoch: null, shallowError: 'shallow history boundary unreadable' };
  }
  if (grafts.length === 0) return { isShallow: true, shallowBoundaryEpoch: null, shallowError: 'shallow history boundary unreadable' };

  let newestGraft: number | null = null;
  let sawError = false;
  for (const graft of grafts) {
    const anc = gitSync(cwd, ['merge-base', '--is-ancestor', graft, ref]);
    if (anc.runtimeError) { sawError = true; continue; }
    if (anc.status !== 0) continue;
    const r = gitSync(cwd, ['log', '-1', '--format=%ct', graft]);
    if (r.runtimeError || r.status !== 0) { sawError = true; continue; }
    const ct = Number(r.stdout.trim());
    if (Number.isFinite(ct) && (newestGraft === null || ct > newestGraft)) newestGraft = ct;
  }
  if (sawError && newestGraft === null) return { isShallow: true, shallowBoundaryEpoch: null, shallowError: 'shallow history boundary unreadable' };
  return { isShallow: newestGraft !== null, shallowBoundaryEpoch: newestGraft, shallowError: null };
}

export function runSecondLookOnRepo(options: { cwd: string; ref: string; sinceEpoch: number; untilEpoch?: number; obsEpoch?: number }): SecondLookResult {
  if (!options.ref || options.ref.startsWith('-')) {
    const reason = 'invalid git ref';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }
  const tipRes = gitSync(options.cwd, ['log', '-1', '--format=%ct', options.ref]);
  if (tipRes.runtimeError || tipRes.status !== 0 || !tipRes.stdout.trim()) {
    const reason = tipRes.runtimeError ?? 'no commits on ref';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }
  const refTipEpoch = Number(tipRes.stdout.trim());
  if (!Number.isFinite(refTipEpoch)) {
    const reason = 'could not read ref timestamp';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }
  const commits = loadGitCommits(options.cwd, options.ref, options.sinceEpoch, options.untilEpoch);
  if (commits === null) {
    const reason = 'git log failed or output exceeded buffer';
    return { reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } };
  }
  const { isShallow, shallowBoundaryEpoch, shallowError } = readShallowState(options.cwd, options.ref);
  return computeSecondLook({
    commits, sinceEpoch: options.sinceEpoch, untilEpoch: options.untilEpoch, obsEpoch: options.obsEpoch,
    refTipEpoch, isShallow, shallowBoundaryEpoch, shallowError, resolver: makeGitResolver(options.cwd),
  });
}

function main(argv: string[]): number {
  let ref = 'HEAD';
  let sinceEpochStr = '';
  let untilEpochStr = '';
  let obsEpochStr = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ref') ref = argv[++i] ?? 'HEAD';
    else if (argv[i] === '--since-epoch') sinceEpochStr = argv[++i] ?? '';
    else if (argv[i] === '--until-epoch') untilEpochStr = argv[++i] ?? '';
    else if (argv[i] === '--obs-epoch') obsEpochStr = argv[++i] ?? '';
  }
  const sinceEpoch = Number(sinceEpochStr);
  const untilEpoch = untilEpochStr ? Number(untilEpochStr) : undefined;
  const obsEpoch = obsEpochStr ? Number(obsEpochStr) : undefined;
  if (!sinceEpochStr || !Number.isFinite(sinceEpoch) || (untilEpoch !== undefined && !Number.isFinite(untilEpoch)) || (obsEpoch !== undefined && !Number.isFinite(obsEpoch))) {
    const reason = 'window bounds did not resolve';
    for (const line of formatSecondLook({ reverts: { status: 'unavailable', reason }, followups: { status: 'unavailable', reason } })) {
      process.stdout.write(`${line}\n`);
    }
    return 0;
  }
  const result = runSecondLookOnRepo({ cwd: process.cwd(), ref, sinceEpoch, untilEpoch, obsEpoch });
  for (const line of formatSecondLook(result)) process.stdout.write(`${line}\n`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
