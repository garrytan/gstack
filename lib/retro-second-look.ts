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
 *      defect rate, and never estimating token counts from git. Commits inside
 *      the trailing 48h observation window are reported as unsettled; windows
 *      with no settled commits or truncated shallow history emit unavailable.
 *
 * Local git reads only (zero network ops, zero third-party deps).
 *
 * CLI (bin/gstack-retro-metrics):
 *   --ref <git-ref> --since-epoch <sec> [--until-epoch <sec>]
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
  /^(?:v?\d+\.\d+\.\d+(?:\.\d+)?(?:\s+release\b|\s*$|\s*\([#!]\d+\)\s*$)|bump version\b|release\s+v?\d+\.\d+|chore(?:\(release\))?:\s*(?:release|bump|stamp)\b)/i;
const GH_REVERTS_PR_RE = /\breverts\s+(?:[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)?([#!])(\d+)\b/gi;
const PR_REF_RE = /([#!])(\d+)/g;
const QUOTED_REVERT_RE = /^revert\s+"(.+?)"(?:\s+\([#!]\d+\))?\s*$/i;
const CONVENTIONAL_REVERT_RE = /^revert(?:\([^)]+\))?!?:\s/i;
const HEX_SHA_RE = /\b([0-9a-f]{7,40})\b/gi;
const GENERATED_DIR_RE =
  /(^|\/)(\.build|build|dist|out|target|vendor|node_modules|DerivedData|\.next|\.nuxt|__pycache__|coverage)\//;
const VERSION_META_FILES = new Set(['VERSION', 'package.json']);
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export interface SecondLookCommit {
  sha: string;
  shortSha: string;
  ct: number;
  parentCount: number;
  subject: string;
  body: string;
  files: string[];
}

export interface TargetResolver {
  isAncestor(targetSha: string, parentRef: string): boolean;
  findPriorByPr(parentRef: string, prRef: string): string | null;
  findPriorByTitle(parentRef: string, quotedTitle: string): string | null;
}

export interface LinkedRevert {
  shortSha: string;
  target: string;
  kind: 'body-sha' | 'subject-pr' | 'subject-title' | 'subject-sha';
  subject: string;
}

export interface FollowUpFileSummary {
  file: string;
  count: number;
  sample: string;
}

export type RevertReport =
  | { status: 'ok'; reverts: LinkedRevert[] }
  | { status: 'unavailable'; reason: string };

export type FollowUpReport =
  | {
      status: 'ok';
      followedCommits: number;
      settledCommits: number;
      unsettledCommits: number;
      topFiles: FollowUpFileSummary[];
    }
  | { status: 'unavailable'; reason: string };

export interface SecondLookResult {
  reverts: RevertReport;
  followups: FollowUpReport;
}

export interface SecondLookInput {
  commits: readonly SecondLookCommit[];
  sinceEpoch: number;
  untilEpoch?: number;
  refTipEpoch: number;
  isShallow: boolean;
  shallowBoundaryEpoch: number | null;
  resolver: TargetResolver;
}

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
  for (const line of body.split('\n')) {
    if (/^\*\s+/.test(line)) break;
    top.push(line);
  }
  return top.join('\n');
}

export function isEligibleProductionFile(filePath: string): boolean {
  if (!filePath || GENERATED_DIR_RE.test(filePath)) return false;
  if (VERSION_META_FILES.has(filePath)) return false;
  return classifyPath(filePath) === 'production';
}

export function isPureReleaseCommit(subject: string): boolean {
  return PURE_RELEASE_RE.test(subject.trim());
}

function extractBodyRevertShas(text: string): string[] {
  const globalRe = new RegExp(REVERT_BODY_RE.source, 'gi');
  const shas: string[] = [];
  for (const m of text.matchAll(globalRe)) {
    const shaMatch = m[0].match(/([0-9a-f]{7,64})$/i);
    if (shaMatch) shas.push(shaMatch[1]!);
  }
  return shas;
}

function sanitizeLineField(text: string, maxLen: number): string {
  const cleaned = text.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function classifyLinkedRevert(
  commit: SecondLookCommit,
  resolver: TargetResolver,
  isShallow: boolean,
):
  | { status: 'linked'; revert: LinkedRevert }
  | { status: 'unverifiable-shallow'; target: string }
  | { status: 'none' } {
  if (commit.parentCount === 0) return { status: 'none' };

  const parentRef = `${commit.sha}^1`;
  const stripped = stripVersionPrefix(commit.subject.trim());
  const subjIsRevert = REVERT_SUBJECT_RE.test(stripped);
  const bodyForSha = subjIsRevert ? commit.body : stripSquashBullets(commit.body);

  const bodyShas = extractBodyRevertShas(bodyForSha);
  for (const sha of bodyShas) {
    if (resolver.isAncestor(sha, parentRef)) {
      return {
        status: 'linked',
        revert: { shortSha: commit.shortSha, kind: 'body-sha', target: sha.slice(0, 10), subject: commit.subject },
      };
    }
  }

  if (!subjIsRevert) {
    if (isShallow && bodyShas.length > 0) {
      return { status: 'unverifiable-shallow', target: bodyShas[0]!.slice(0, 10) };
    }
    return { status: 'none' };
  }

  const selfPr = trailingPrRef(commit.subject);
  const prCandidates: string[] = [];
  for (const m of commit.body.matchAll(GH_REVERTS_PR_RE)) {
    prCandidates.push(`${m[1]}${m[2]}`);
  }
  const isConvOrQuoted = CONVENTIONAL_REVERT_RE.test(stripped) || QUOTED_REVERT_RE.test(stripped);
  if (isConvOrQuoted) {
    for (const m of `${stripped}\n${commit.body}`.matchAll(PR_REF_RE)) {
      const ref = `${m[1]}${m[2]}`;
      if (ref !== selfPr) prCandidates.push(ref);
    }
  }
  const uniquePrs = [...new Set(prCandidates)];
  for (const ref of uniquePrs) {
    const hit = resolver.findPriorByPr(parentRef, ref);
    if (hit) {
      return {
        status: 'linked',
        revert: { shortSha: commit.shortSha, kind: 'subject-pr', target: `${ref} (${hit})`, subject: commit.subject },
      };
    }
  }

  const quoted = stripped.match(QUOTED_REVERT_RE);
  if (quoted) {
    const hit = resolver.findPriorByTitle(parentRef, quoted[1]!);
    if (hit) {
      return {
        status: 'linked',
        revert: { shortSha: commit.shortSha, kind: 'subject-title', target: hit, subject: commit.subject },
      };
    }
  }

  if (CONVENTIONAL_REVERT_RE.test(stripped)) {
    let checked = 0;
    for (const m of commit.body.matchAll(HEX_SHA_RE)) {
      const candidateSha = m[1]!;
      if (!/[0-9]/.test(candidateSha)) continue;
      if (++checked > 20) break;
      if (resolver.isAncestor(candidateSha, parentRef)) {
        return {
          status: 'linked',
          revert: {
            shortSha: commit.shortSha,
            kind: 'subject-sha',
            target: candidateSha.slice(0, 10),
            subject: commit.subject,
          },
        };
      }
    }
  }

  if (isShallow && (bodyShas.length > 0 || uniquePrs.length > 0 || quoted !== null)) {
    const rawTarget = bodyShas[0]?.slice(0, 10) ?? uniquePrs[0] ?? quoted?.[1] ?? 'unknown';
    return { status: 'unverifiable-shallow', target: sanitizeLineField(rawTarget, 40) };
  }

  return { status: 'none' };
}

function computeFollowUps(
  commits: readonly SecondLookCommit[],
  sinceEpoch: number,
  winEndSec: number,
  obsEndSec: number,
  linkedRevertShas: ReadonlySet<string>,
): FollowUpReport {
  const cutoffSec = obsEndSec - FOLLOWUP_WINDOW_SECONDS;
  const eligible = commits.filter(
    (c) => !isPureReleaseCommit(c.subject) && !linkedRevertShas.has(c.sha),
  );
  const inWindowEligible = eligible.filter(
    (c) => c.ct >= sinceEpoch && c.ct <= winEndSec && c.files.some(isEligibleProductionFile),
  );

  const settled = inWindowEligible.filter((c) => c.ct <= cutoffSec);
  const unsettledCount = inWindowEligible.length - settled.length;

  if (obsEndSec - sinceEpoch < FOLLOWUP_WINDOW_SECONDS) {
    const suffix = unsettledCount > 0 ? `${unsettledCount} unsettled` : '0 eligible commits';
    return { status: 'unavailable', reason: `observation window < 48h; ${suffix}` };
  }
  if (inWindowEligible.length === 0) {
    return { status: 'unavailable', reason: 'no eligible production commits in window' };
  }
  if (settled.length === 0) {
    return { status: 'unavailable', reason: `0 settled commits; ${unsettledCount} within last 48h` };
  }

  const settledShas = new Set(settled.map((c) => c.sha));
  const touchesByFile = new Map<string, Array<{ commit: SecondLookCommit; order: number }>>();
  eligible.forEach((commit, order) => {
    const seen = new Set<string>();
    for (const f of commit.files) {
      if (!isEligibleProductionFile(f) || seen.has(f)) continue;
      seen.add(f);
      let list = touchesByFile.get(f);
      if (!list) {
        list = [];
        touchesByFile.set(f, list);
      }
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
        if (existing) {
          existing.count++;
        } else {
          const hours = (delta / 3600).toFixed(1);
          fileSummaries.set(file, {
            file,
            count: 1,
            sample: `${prev.shortSha}->${next.shortSha}(${hours}h)`,
          });
        }
      }
    }
  }

  const topFiles = [...fileSummaries.values()]
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.file.localeCompare(b.file)))
    .slice(0, MAX_FOLLOWUP_FILES);

  return {
    status: 'ok',
    followedCommits: followedShas.size,
    settledCommits: settled.length,
    unsettledCommits: unsettledCount,
    topFiles,
  };
}

export function computeSecondLook(input: SecondLookInput): SecondLookResult {
  const { commits, sinceEpoch, untilEpoch, refTipEpoch, isShallow, shallowBoundaryEpoch, resolver } = input;
  if (isShallow && shallowBoundaryEpoch !== null && shallowBoundaryEpoch >= sinceEpoch) {
    const reason = 'shallow history cuts into window';
    return {
      reverts: { status: 'unavailable', reason },
      followups: { status: 'unavailable', reason },
    };
  }

  const winEndSec = untilEpoch !== undefined ? Math.min(untilEpoch, refTipEpoch) : refTipEpoch;
  const linkedReverts: LinkedRevert[] = [];
  const linkedRevertShas = new Set<string>();
  let unverifiableReason: string | null = null;

  for (const commit of commits) {
    if (commit.ct < sinceEpoch || commit.ct > winEndSec + FOLLOWUP_WINDOW_SECONDS) continue;
    const inWindow = commit.ct <= winEndSec;
    const verdict = classifyLinkedRevert(commit, resolver, isShallow);
    if (verdict.status === 'linked') {
      linkedRevertShas.add(commit.sha);
      if (inWindow) linkedReverts.push(verdict.revert);
    } else if (inWindow && verdict.status === 'unverifiable-shallow' && unverifiableReason === null) {
      unverifiableReason = `shallow history; cannot verify revert target ${verdict.target}`;
    }
  }

  const reverts: RevertReport =
    unverifiableReason !== null
      ? { status: 'unavailable', reason: unverifiableReason }
      : { status: 'ok', reverts: linkedReverts };

  const followups = computeFollowUps(commits, sinceEpoch, winEndSec, refTipEpoch, linkedRevertShas);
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
      const target = sanitizeLineField(r.target, 48).replace(/\|/g, '/');
      const subject = sanitizeLineField(r.subject, 120);
      lines.push(`SECOND_LOOK_REVERT: ${r.shortSha}|target=${target}|${subject}`);
    }
    if (list.length > MAX_REVERT_LINES) {
      lines.push(`SECOND_LOOK_REVERT_LIST_TRUNCATED: showing ${MAX_REVERT_LINES} of ${list.length}`);
    }
  }

  if (result.followups.status === 'unavailable') {
    lines.push(`SECOND_LOOK_FOLLOWUPS_48H: unavailable (${sanitizeLineField(result.followups.reason, 120)})`);
  } else {
    const { followedCommits, settledCommits, unsettledCommits, topFiles } = result.followups;
    const pct = Math.round((followedCommits * 100) / settledCommits);
    lines.push(
      `SECOND_LOOK_FOLLOWUPS_48H: ${followedCommits}/${settledCommits} (${pct}%) settled commits (unsettled=${unsettledCommits}; clues only, not defects)`,
    );
    for (const f of topFiles) {
      const safePath = sanitizeLineField(f.file, 160).replace(/\|/g, '/');
      lines.push(`SECOND_LOOK_FOLLOWUP_FILE: ${f.count}|${safePath}|${f.sample}`);
    }
  }
  return lines;
}

function gitSync(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf-8',
    maxBuffer: GIT_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
  });
  return { ok: r.status === 0 && !r.error, stdout: r.stdout ?? '' };
}

function parseRenamePath(rawPath: string): string {
  let p = rawPath.trim();
  if (p.includes(' => ')) {
    p = p.replace(/\{[^{}]* => ([^{}]*)\}/g, '$1');
    if (p.includes(' => ')) p = p.split(' => ').pop()!.trim();
  }
  return p;
}

function loadGitCommits(
  cwd: string,
  ref: string,
  sinceEpoch: number,
  untilEpoch?: number,
): SecondLookCommit[] | null {
  const args = [
    '-c',
    'core.quotePath=false',
    'log',
    ref,
    `--since=@${sinceEpoch}`,
    '--format=%x1e%H%x1f%h%x1f%ct%x1f%P%x1f%s%x1f%b%x1d',
    '--numstat',
  ];
  if (untilEpoch !== undefined) {
    args.splice(5, 0, `--until=@${untilEpoch + FOLLOWUP_WINDOW_SECONDS}`);
  }
  const r = gitSync(cwd, args);
  if (!r.ok) return null;

  const commits: SecondLookCommit[] = [];
  for (const rec of r.stdout.split('\x1e')) {
    if (!rec) continue;
    const sepIdx = rec.indexOf('\x1d');
    const meta = sepIdx === -1 ? rec : rec.slice(0, sepIdx);
    const numstat = sepIdx === -1 ? '' : rec.slice(sepIdx + 1);
    const [sha, shortSha, ctStr, parentsStr = '', subject = '', body = ''] = meta.split('\x1f');
    if (!sha || !shortSha) continue;
    const ct = Number(ctStr);
    if (!Number.isFinite(ct)) continue;
    const parentCount = parentsStr.trim() ? parentsStr.trim().split(/\s+/).length : 0;
    const files: string[] = [];
    for (const line of numstat.split('\n')) {
      const m = line.match(/^(?:\d+|-)\t(?:\d+|-)\t(.+)$/);
      if (!m) continue;
      files.push(parseRenamePath(m[1]!));
    }
    commits.push({
      sha,
      shortSha,
      ct,
      parentCount,
      subject: subject.trim(),
      body: body.trim(),
      files,
    });
  }
  return commits.reverse();
}

function makeGitResolver(cwd: string): TargetResolver {
  return {
    isAncestor(targetSha: string, parentRef: string): boolean {
      return gitSync(cwd, ['merge-base', '--is-ancestor', targetSha, parentRef]).ok;
    },
    findPriorByPr(parentRef: string, prRef: string): string | null {
      const r = gitSync(cwd, ['log', parentRef, '--fixed-strings', `--grep=${prRef}`, '--format=%h|%s', '-n', '20']);
      if (!r.ok) return null;
      const escaped = prRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const exact = new RegExp(`(^|[^0-9])${escaped}(?![0-9])`);
      for (const line of r.stdout.split('\n')) {
        if (!line) continue;
        const idx = line.indexOf('|');
        if (idx === -1) continue;
        if (exact.test(line.slice(idx + 1))) return line.slice(0, idx);
      }
      return null;
    },
    findPriorByTitle(parentRef: string, quotedTitle: string): string | null {
      const targetNorm = normalizeSubjectForTitleMatch(quotedTitle);
      if (!targetNorm) return null;
      const r = gitSync(cwd, [
        'log',
        parentRef,
        '--fixed-strings',
        `--grep=${quotedTitle}`,
        '--format=%h|%s',
        '-n',
        '20',
      ]);
      if (!r.ok) return null;
      for (const line of r.stdout.split('\n')) {
        if (!line) continue;
        const idx = line.indexOf('|');
        if (idx === -1) continue;
        if (normalizeSubjectForTitleMatch(line.slice(idx + 1)) === targetNorm) {
          return line.slice(0, idx);
        }
      }
      return null;
    },
  };
}

function readShallowState(cwd: string, ref: string): { isShallow: boolean; shallowBoundaryEpoch: number | null } {
  const shallowRes = gitSync(cwd, ['rev-parse', '--is-shallow-repository']);
  if (!shallowRes.ok || shallowRes.stdout.trim() !== 'true') {
    return { isShallow: false, shallowBoundaryEpoch: null };
  }
  const pathRes = gitSync(cwd, ['rev-parse', '--git-path', 'shallow']);
  if (!pathRes.ok) return { isShallow: true, shallowBoundaryEpoch: null };
  const shallowFile = path.resolve(cwd, pathRes.stdout.trim());
  if (!fs.existsSync(shallowFile)) return { isShallow: true, shallowBoundaryEpoch: null };

  const grafts = fs
    .readFileSync(shallowFile, 'utf-8')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  let newestGraft: number | null = null;
  for (const graft of grafts) {
    if (!gitSync(cwd, ['merge-base', '--is-ancestor', graft, ref]).ok) continue;
    const r = gitSync(cwd, ['log', '-1', '--format=%ct', graft]);
    if (!r.ok) continue;
    const ct = Number(r.stdout.trim());
    if (Number.isFinite(ct) && (newestGraft === null || ct > newestGraft)) {
      newestGraft = ct;
    }
  }
  return { isShallow: newestGraft !== null, shallowBoundaryEpoch: newestGraft };
}

export function runSecondLookOnRepo(options: {
  cwd: string;
  ref: string;
  sinceEpoch: number;
  untilEpoch?: number;
}): SecondLookResult {
  if (!options.ref || options.ref.startsWith('-')) {
    const reason = 'invalid git ref';
    return {
      reverts: { status: 'unavailable', reason },
      followups: { status: 'unavailable', reason },
    };
  }
  const tipRes = gitSync(options.cwd, ['log', '-1', '--format=%ct', options.ref]);
  if (!tipRes.ok || !tipRes.stdout.trim()) {
    const reason = 'no commits on ref';
    return {
      reverts: { status: 'unavailable', reason },
      followups: { status: 'unavailable', reason },
    };
  }
  const refTipEpoch = Number(tipRes.stdout.trim());
  if (!Number.isFinite(refTipEpoch)) {
    const reason = 'could not read ref timestamp';
    return {
      reverts: { status: 'unavailable', reason },
      followups: { status: 'unavailable', reason },
    };
  }

  const commits = loadGitCommits(options.cwd, options.ref, options.sinceEpoch, options.untilEpoch);
  if (commits === null) {
    const reason = 'git log failed or output exceeded buffer';
    return {
      reverts: { status: 'unavailable', reason },
      followups: { status: 'unavailable', reason },
    };
  }

  const { isShallow, shallowBoundaryEpoch } = readShallowState(options.cwd, options.ref);
  return computeSecondLook({
    commits,
    sinceEpoch: options.sinceEpoch,
    untilEpoch: options.untilEpoch,
    refTipEpoch,
    isShallow,
    shallowBoundaryEpoch,
    resolver: makeGitResolver(options.cwd),
  });
}

function main(argv: string[]): number {
  let ref = 'HEAD';
  let sinceEpochStr = '';
  let untilEpochStr = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ref') ref = argv[++i] ?? 'HEAD';
    else if (argv[i] === '--since-epoch') sinceEpochStr = argv[++i] ?? '';
    else if (argv[i] === '--until-epoch') untilEpochStr = argv[++i] ?? '';
  }

  const sinceEpoch = Number(sinceEpochStr);
  const untilEpoch = untilEpochStr ? Number(untilEpochStr) : undefined;
  if (!sinceEpochStr || !Number.isFinite(sinceEpoch) || (untilEpoch !== undefined && !Number.isFinite(untilEpoch))) {
    const reason = 'window bounds did not resolve';
    for (const line of formatSecondLook({
      reverts: { status: 'unavailable', reason },
      followups: { status: 'unavailable', reason },
    })) {
      process.stdout.write(`${line}\n`);
    }
    return 0;
  }

  const result = runSecondLookOnRepo({ cwd: process.cwd(), ref, sinceEpoch, untilEpoch });
  for (const line of formatSecondLook(result)) {
    process.stdout.write(`${line}\n`);
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
