/**
 * Pure parsing, normalization, landing-identity matching, and raw POSIX path
 * byte decoding for lib/retro-second-look.ts (zero I/O, zero third-party deps).
 */
import { REVERT_SUBJECT_RE } from './bug-mine-classify';

export interface SecondLookCommit {
  sha: string; shortSha: string; ct: number; parentCount: number;
  subject: string; body: string; files: string[];
}
export interface PrCandidate { ref: string; repo?: string; source: 'explicit' | 'inferred'; }

const VERSION_PREFIX_RE = /^v[0-9][0-9.]*\s+/;
const REPO_QUALIFIER_PAT = '[a-zA-Z0-9_.-]+(?:\\/[a-zA-Z0-9_.-]+)+';
const PR_TARGET_PAT = '(?:(?:(?:pull|merge)\\s+request|pr|mr)\\s+)?(?:(' + REPO_QUALIFIER_PAT + '))?([#!])(\\d+)(?![0-9])';
const GH_REVERTS_PR_RE = new RegExp('\\breverts\\s+' + PR_TARGET_PAT, 'gi');
const DIRECT_REVERT_PR_RE = new RegExp('^revert\\s+' + PR_TARGET_PAT + '(?!\\s+(?:if|unless|when|in\\s+case|should)\\b)(?=\\s|$|[:(.,;!\\-])', 'i');
const BODY_DIRECT_REVERT_LINE_RE = new RegExp('^(?:this\\s+)?reverts?\\s+' + PR_TARGET_PAT + '(?:\\s*\\.)?$', 'i');
const PR_REF_RE = new RegExp('(?:^|[\\s(\\["-])(?:(' + REPO_QUALIFIER_PAT + '))?([#!])(\\d+)(?![0-9])', 'g');
const TRAILING_QUALIFIED_PR_RE = new RegExp('\\((?:(' + REPO_QUALIFIER_PAT + '))?([#!])(\\d+)\\)\\s*$');
export const QUOTED_REVERT_RE = /^revert\s+"(.+?)"(?:\s+\([#!]\d+\))?\s*$/i;
const CONVENTIONAL_REVERT_RE = /^revert(?:\([^)]+\))?!?:\s/i;
const MERGE_PR_SUBJECT_RE = /^Merge pull request #(\d+)\b/i;
const MERGE_BRANCH_SUBJECT_RE = /^Merge branch\s+/i;
const SEE_MR_RE = /\bSee merge request\s+[^\s]*?(!\d+)(?![0-9])/i;
const SEE_MR_QUALIFIED_RE = new RegExp('\\bSee merge request\\s+(?:(' + REPO_QUALIFIER_PAT + '))?(!\\d+)(?![0-9])', 'gi');
const DIRECT_REVERT_SHA_RE = /^revert\s+(?:commit\s+)?([0-9a-f]{64}|[0-9a-f]{7,40})\b/i;
const SUBJECT_REVERT_SHA_RE = /\breverts?\s+(?:commit\s+)?([0-9a-f]{64}|[0-9a-f]{7,40})\b/gi;
const SUBJECT_COMMIT_SHA_RE = /\bcommit\s+([0-9a-f]{64}|[0-9a-f]{7,40})\b/gi;
const BODY_REVERT_SHA_RE = /(?:\breverts|^[\t ]*revert)\s+(?:commit\s+)?([0-9a-f]{64}|[0-9a-f]{7,40})\b/gim;
const HEX_SHA_RE = /\b([0-9a-f]{64}|[0-9a-f]{7,40})\b/gi;
const MAX_PR_CANDIDATES = 15;
const MAX_SHA_CANDIDATES = 15;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const UTF8_LOSSY = new TextDecoder('utf-8', { ignoreBOM: true });

export function stripVersionPrefix(subject: string): string {
  return subject.replace(VERSION_PREFIX_RE, '');
}
export function normalizeSubjectForTitleMatch(subject: string): string {
  return stripVersionPrefix(subject).replace(/\s+\([#!]\d+\)\s*$/, '').trim().toLowerCase();
}
export function trailingPrRef(subject: string): string | null {
  const m = subject.match(/\(([#!]\d+)\)\s*$/);
  return m ? m[1]! : null;
}
export function stripSquashBullets(body: string): string {
  const top: string[] = [];
  for (const line of body.split('\n')) { if (/^\*\s+/.test(line)) break; top.push(line); }
  return top.join('\n');
}
function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}
export function parseOriginRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const url = trimmed.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+)$/i);
  if (url) return url[1]!.toLowerCase();
  const ssh = trimmed.match(/^[^@/:]+@[^:/]+:([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+)$/);
  return ssh ? ssh[1]!.toLowerCase() : null;
}
export function parseConfiguredRemoteSlugs(remoteVerboseOutput: string): Set<string> {
  const slugs = new Set<string>();
  for (const line of remoteVerboseOutput.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const slug = parseOriginRepoSlug(parts[1]!);
    if (slug) slugs.add(slug);
  }
  return slugs;
}
export function matchPrLanding(
  subject: string,
  body: string,
  parentCount: number,
  prRef: string,
  repoQualifier?: string,
  requireExplicitRepoMatch: boolean = false,
): 'match' | 'conflict' | 'none' {
  const trimmed = subject.trim();
  const expectedRepo = repoQualifier?.toLowerCase();
  if (parentCount > 1 || /^Merge\s/i.test(trimmed)) {
    let sawConflict = false;
    let sawUnqualified = false;
    for (const m of body.matchAll(SEE_MR_QUALIFIED_RE)) {
      if (m[2] !== prRef) continue;
      const footerSlug = m[1]?.toLowerCase();
      if (!expectedRepo) return 'match';
      if (footerSlug) {
        if (footerSlug === expectedRepo) return 'match';
        sawConflict = true;
      } else {
        sawUnqualified = true;
      }
    }
    if (sawUnqualified && !requireExplicitRepoMatch) return 'match';
    if (sawConflict) return 'conflict';
  }
  if (requireExplicitRepoMatch) return 'none';
  const escaped = prRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\(${escaped}\\)$`).test(trimmed)) return 'match';
  if (new RegExp(`^Merge pull request ${escaped}(?![0-9])`, 'i').test(trimmed)) return 'match';
  if (new RegExp(`^Merge branch .*${escaped}(?![0-9])`, 'i').test(trimmed)) return 'match';
  return 'none';
}
export function matchesPrLandingIdentity(subject: string, body: string, parentCount: number, prRef: string, repoQualifier?: string): boolean {
  return matchPrLanding(subject, body, parentCount, prRef, repoQualifier, false) === 'match';
}
function extractLandingPrRef(subject: string, body: string, parentCount: number): string | null {
  const trimmed = subject.trim();
  const trail = trailingPrRef(trimmed);
  if (trail) return trail;
  const gh = trimmed.match(MERGE_PR_SUBJECT_RE);
  if (gh) return `#${gh[1]}`;
  if (parentCount > 1 || /^Merge\s/i.test(trimmed)) {
    const mr = body.match(SEE_MR_RE);
    if (mr) return mr[1]!;
  }
  return null;
}
export function matchesTitleLandingIdentity(subject: string, body: string, parentCount: number, quotedTitle: string): boolean {
  const targetNorm = normalizeSubjectForTitleMatch(quotedTitle);
  if (!targetNorm) return false;
  const quotedPr = trailingPrRef(quotedTitle);
  const candidatePr = extractLandingPrRef(subject, body, parentCount);
  if (quotedPr && candidatePr && candidatePr !== quotedPr) return false;
  if (normalizeSubjectForTitleMatch(subject) === targetNorm) return true;
  const trimmed = subject.trim();
  if (parentCount > 1 && (MERGE_PR_SUBJECT_RE.test(trimmed) || MERGE_BRANCH_SUBJECT_RE.test(trimmed))) {
    const bodyTitle = firstNonEmptyLine(body);
    if (bodyTitle && normalizeSubjectForTitleMatch(bodyTitle) === targetNorm) return true;
  }
  return false;
}

function collectUniqueShas(candidates: Iterable<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const sha of candidates) {
    const lower = sha.toLowerCase();
    if (seen.has(lower) || out.length >= MAX_SHA_CANDIDATES) continue;
    seen.add(lower);
    out.push(sha);
  }
  return out;
}

export function extractDirectSubjectShas(strippedSubject: string): string[] {
  const found: string[] = [];
  const direct = strippedSubject.match(DIRECT_REVERT_SHA_RE);
  if (direct) found.push(direct[1]!);
  for (const m of strippedSubject.matchAll(SUBJECT_REVERT_SHA_RE)) found.push(m[1]!);
  return collectUniqueShas(found);
}

export function extractFallbackRevertShas(strippedSubject: string, body: string): string[] {
  const found: string[] = [];
  for (const m of stripSquashBullets(body).matchAll(BODY_REVERT_SHA_RE)) found.push(m[1]!);
  for (const m of strippedSubject.matchAll(SUBJECT_COMMIT_SHA_RE)) found.push(m[1]!);
  return collectUniqueShas(found);
}

export function extractLooseConventionalShas(strippedSubject: string): string[] {
  if (!CONVENTIONAL_REVERT_RE.test(strippedSubject)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of strippedSubject.matchAll(HEX_SHA_RE)) {
    const sha = m[1]!;
    const lower = sha.toLowerCase();
    if (/[0-9]/.test(sha) && /[a-f]/i.test(sha) && !seen.has(lower) && out.length < MAX_SHA_CANDIDATES) {
      seen.add(lower);
      out.push(sha);
    }
  }
  return out;
}

export function extractPrCandidates(strippedSubject: string, body: string, selfPr: string | null): PrCandidate[] {
  const raw: PrCandidate[] = [];
  const qualifiedRefs = new Set<string>();
  const push = (ref: string, repo: string | undefined, source: 'explicit' | 'inferred') => {
    if (!repo && ref === selfPr) return;
    if (repo) qualifiedRefs.add(ref);
    raw.push(repo ? { ref, repo, source } : { ref, source });
  };
  const topBody = stripSquashBullets(body);
  const direct = strippedSubject.match(DIRECT_REVERT_PR_RE);
  if (direct) push(`${direct[2]}${direct[3]}`, direct[1] || undefined, 'explicit');
  for (const m of topBody.matchAll(GH_REVERTS_PR_RE)) push(`${m[2]}${m[3]}`, m[1] || undefined, 'explicit');
  for (const line of topBody.split('\n')) {
    const lineMatch = line.trim().match(BODY_DIRECT_REVERT_LINE_RE);
    if (lineMatch) push(`${lineMatch[2]}${lineMatch[3]}`, lineMatch[1] || undefined, 'explicit');
  }
  const quotedMatch = strippedSubject.match(QUOTED_REVERT_RE);
  if (quotedMatch) {
    const trail = quotedMatch[1]!.match(TRAILING_QUALIFIED_PR_RE);
    if (trail) push(`${trail[2]}${trail[3]}`, trail[1] || undefined, 'inferred');
  }
  if (CONVENTIONAL_REVERT_RE.test(strippedSubject) || quotedMatch) {
    for (const m of strippedSubject.matchAll(PR_REF_RE)) push(`${m[2]}${m[3]}`, m[1] || undefined, 'inferred');
  }
  const out: PrCandidate[] = [];
  const seen = new Set<string>();
  const ordered = [...raw.filter((c) => c.source === 'explicit'), ...raw.filter((c) => c.source === 'inferred')];
  for (const cand of ordered) {
    if (!cand.repo && qualifiedRefs.has(cand.ref)) continue;
    const key = `${(cand.repo ?? '').toLowerCase()}|${cand.ref}`;
    if (seen.has(key) || out.length >= MAX_PR_CANDIDATES) continue;
    seen.add(key);
    out.push(cand);
  }
  return out;
}

export function unwrapMergeCommit(commit: SecondLookCommit): { subject: string; body: string; selfPr: string | null } {
  const rawSubject = commit.subject.trim();
  let selfPr = trailingPrRef(rawSubject);
  if (commit.parentCount <= 1) return { subject: rawSubject, body: commit.body, selfPr };
  const ghMerge = rawSubject.match(MERGE_PR_SUBJECT_RE);
  const glMerge = !ghMerge && MERGE_BRANCH_SUBJECT_RE.test(rawSubject);
  if (!ghMerge && !glMerge) return { subject: rawSubject, body: commit.body, selfPr };
  if (ghMerge) selfPr = `#${ghMerge[1]}`;
  else {
    const mrMatch = commit.body.match(SEE_MR_RE);
    if (mrMatch) selfPr = mrMatch[1]!;
  }
  const lines = commit.body.split('\n');
  const firstIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstIdx !== -1 && REVERT_SUBJECT_RE.test(stripVersionPrefix(lines[firstIdx]!.trim()))) {
    return { subject: lines[firstIdx]!.trim(), body: lines.slice(firstIdx + 1).join('\n'), selfPr };
  }
  const bulletBoundary = lines.findIndex((l) => /^\*\s+/.test(l));
  const searchEnd = bulletBoundary === -1 ? lines.length : bulletBoundary;
  for (let i = 0; i < searchEnd; i++) {
    const m = lines[i]!.trim().match(BODY_DIRECT_REVERT_LINE_RE);
    if (!m) continue;
    const ref = `${m[2]}${m[3]}`;
    if (!m[1] && ref === selfPr) continue;
    const normalized = m[1] ? `Revert ${m[1]}${ref}` : `Revert ${ref}`;
    const rest = [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n');
    return { subject: normalized, body: rest, selfPr };
  }
  return { subject: rawSubject, body: commit.body, selfPr };
}

function isLoneLowSurrogateAt(text: string, idx: number): boolean {
  if (idx >= text.length) return false;
  const code = text.charCodeAt(idx);
  if (code < 0xdc80 || code > 0xdcff) return false;
  const prev = idx > 0 ? text.charCodeAt(idx - 1) : 0;
  return prev < 0xd800 || prev > 0xdbff;
}

function escapeLoneSurrogates(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (isLoneLowSurrogateAt(text, i)) {
      out += `\\x${(text.charCodeAt(i) - 0xdc00).toString(16).padStart(2, '0')}`;
      continue;
    }
    if (text[i] === '\\') {
      let j = i;
      while (j < text.length && text[j] === '\\') j++;
      const runLen = j - i;
      const needsDouble = isLoneLowSurrogateAt(text, j) || /^x[0-9a-f]{2}/i.test(text.slice(j, j + 3));
      out += '\\'.repeat(needsDouble ? runLen * 2 : runLen);
      i = j - 1;
      continue;
    }
    out += text[i]!;
  }
  return out;
}

export function sanitizeLineField(text: string, maxLen: number): string {
  const cleaned = escapeLoneSurrogates(text).replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  const lastKept = cleaned.charCodeAt(maxLen - 2);
  const cut = lastKept >= 0xd800 && lastKept <= 0xdbff ? maxLen - 2 : maxLen - 1;
  return `${cleaned.slice(0, cut)}…`;
}

export function decodeRawGitPath(bytes: Uint8Array): string {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    let out = '';
    let i = 0;
    while (i < bytes.length) {
      const b0 = bytes[i]!;
      if (b0 < 0x80) { out += String.fromCharCode(b0); i++; continue; }
      const len = b0 >= 0xc2 && b0 <= 0xdf ? 2 : b0 >= 0xe0 && b0 <= 0xef ? 3 : b0 >= 0xf0 && b0 <= 0xf4 ? 4 : 0;
      if (len > 0 && i + len <= bytes.length) {
        try { out += UTF8_FATAL.decode(bytes.subarray(i, i + len)); i += len; continue; } catch {}
      }
      out += String.fromCharCode(0xdc00 + b0);
      i++;
    }
    return out;
  }
}

function bytesEqualAscii(slice: Uint8Array, ascii: string): boolean {
  if (slice.length !== ascii.length) return false;
  for (let i = 0; i < ascii.length; i++) if (slice[i] !== ascii.charCodeAt(i)) return false;
  return true;
}

function parseNameOnlyZRecords<T>(
  parts: readonly T[],
  isMarker: (part: T) => boolean,
  decodeMeta: (part: T) => string,
  decodeFile: (part: T, isFirst: boolean) => string,
): SecondLookCommit[] {
  const commits: SecondLookCommit[] = [];
  let i = 0;
  while (i < parts.length) {
    if (!isMarker(parts[i]!)) { i++; continue; }
    if (i + 6 >= parts.length) break;
    const sha = decodeMeta(parts[i + 1]!);
    const shortSha = decodeMeta(parts[i + 2]!);
    const ct = Number(decodeMeta(parts[i + 3]!));
    const parentsStr = decodeMeta(parts[i + 4]!);
    const subject = decodeMeta(parts[i + 5]!);
    const body = decodeMeta(parts[i + 6]!);
    i += 7;
    const files: string[] = [];
    let firstFile = true;
    while (i < parts.length && !isMarker(parts[i]!)) {
      const entry = decodeFile(parts[i]!, firstFile);
      firstFile = false;
      if (entry.length > 0) files.push(entry);
      i++;
    }
    if (!sha || !shortSha || !Number.isFinite(ct)) continue;
    const parentCount = parentsStr.trim() ? parentsStr.trim().split(/\s+/).length : 0;
    commits.push({ sha, shortSha, ct, parentCount, subject: subject.trim(), body: body.trim(), files });
  }
  return commits.reverse();
}

export function parseNameOnlyZCommits(raw: string | Uint8Array, marker: string): SecondLookCommit[] {
  if (typeof raw === 'string') {
    return parseNameOnlyZRecords(
      raw.split('\x00'),
      (p) => p === marker,
      (p) => p,
      (p, first) => (first && p.startsWith('\n') ? p.slice(1) : p),
    );
  }
  const parts: Uint8Array[] = [];
  let start = 0;
  for (let idx = 0; idx < raw.length; idx++) {
    if (raw[idx] === 0) { parts.push(raw.subarray(start, idx)); start = idx + 1; }
  }
  if (start <= raw.length) parts.push(raw.subarray(start));
  return parseNameOnlyZRecords(
    parts,
    (p) => bytesEqualAscii(p, marker),
    (p) => UTF8_LOSSY.decode(p),
    (p, first) => {
      const slice = first && p.length > 0 && p[0] === 0x0a ? p.subarray(1) : p;
      return slice.length > 0 ? decodeRawGitPath(slice) : '';
    },
  );
}
