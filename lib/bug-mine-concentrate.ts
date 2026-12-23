/**
 * Pure deterministic incident deduplication, exposure normalization, and
 * fail-closed ABSTAIN concentration analysis for gstack-bug-mine and /retro.
 * Zero external dependencies and zero I/O.
 */
import {
  classifyCommitIntent,
  compareIsoDatesDesc,
  isConcentrationProdFile,
  isNewerDate,
  normalizePosixPath,
  parentModule,
  stripLeadingVersionPrefix,
  summarizeCommitIntents,
  type CommitIntentSummary,
  type RawCommit,
} from './bug-mine-classify';

export const MIN_CONCENTRATION_COMMITS = 20;
export const MIN_CLUSTER_INCIDENTS = 3;
export const MIN_FILE_DEFECT_SHARE = 0.25;
export const MIN_BASELINE_ENRICHMENT = 1.15;
export const MAX_ENRICHMENT_SHARE_FLOOR = 0.55;
export const MIN_KLOC_FLOOR_LINES = 50;
export const KLOC_SMOOTHING_PRIOR_LINES = 500;
export const TOUCH_SMOOTHING_PRIOR = 3;
const FOLLOWUP_CHAIN_MS = 72 * 3600 * 1000;
const MAX_FOLLOWUP_SPAN_MS = 14 * 24 * 3600 * 1000;
const MERGE_SUBJECT_RE = /^Merge\s/i;
const PAIRED_REVERT_TITLE_RE = /^revert\s+(?:"(.+)"|'(.+)'|\u201c(.+)\u201d)(?:\s+\([#!\d]+\))?\s*$/i;
const TRIVIAL_REVERT_TITLE_RE = /^(?:(?:feat|fix|refactor|test|chore|docs|perf|style|build|ci|revert|wip)(?:\([^)]+\))?!?:?|\S+)$/i;

function normalizeSubjectForMatch(subject: string): string {
  return stripLeadingVersionPrefix(subject)
    .replace(/\s+\(#\d+(?:,\s*#\d+)*\)\s*$/, '')
    .trim()
    .toLowerCase();
}

function extractRevertTargetTitle(subject: string): string | null {
  const m = PAIRED_REVERT_TITLE_RE.exec(stripLeadingVersionPrefix(subject).trim());
  const raw = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  if (!raw) return null;
  const norm = normalizeSubjectForMatch(raw);
  if (norm.length < 8 || TRIVIAL_REVERT_TITLE_RE.test(norm)) return null;
  return norm;
}

export function sanitizeRetroField(value: string): string {
  return value.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').replace(/\|/g, '/').trim();
}
const CONVENTIONAL_PREFIX_RE =
  /^(?:feat|fix|refactor|test|chore|docs|perf|style|build|ci|revert|wip)(?:\([^)]+\))?!?:\s/i;

const CHAIN_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'from', 'with', 'by', 'at', 'as',
  'is', 'are', 'be', 'not', 'no', 'or', 'and', 'if', 'when', 'while', 'after', 'before',
  'into', 'onto', 'out', 'off', 'over', 'under', 'all', 'any', 'can', 'does', 'do',
  'fix', 'fixes', 'fixed', 'fixing', 'bug', 'error', 'issue', 'make', 'keep', 'stop',
  'prevent', 'allow', 'ensure', 'handle', 'check', 'update', 'using', 'use', 'via',
  'only', 'still', 'more', 'new', 'old', 'same', 'non', 'that', 'this', 'its', 'their',
]);

export type AbstainReason =
  | 'shallow_history' | 'low_commit_sample' | 'unclassified_history' | 'low_incident_count' | 'unseparated_churn';

export interface DefectIncident {
  id: string;
  shas: string[];
  commitCount: number;
  productionFiles: string[];
  modules: string[];
  latestDate: string;
  earliestDate: string;
  representativeSubject: string;
  linkedReasons: string[];
}

export interface DedupeResult {
  incidents: DefectIncident[];
  rawDefectCommits: number;
  distinctIncidents: number;
  collapsedChains: number;
  dedupRatio: number;
}

export interface NormalizedConcentrationMetrics {
  distinctIncidents: number;
  rawDefectCommits: number;
  totalTouches: number;
  defectShare: number;
  incidentsPerTouch: number;
  enrichment: number;
  loc: number | null;
  incidentsPerKloc: number | null;
  score: number;
}

export interface FileConcentration extends NormalizedConcentrationMetrics {
  file: string;
  module: string;
  latestDate: string;
  sampleSubjects: string[];
}

export interface ModuleConcentration extends NormalizedConcentrationMetrics {
  module: string;
  files: string[];
}

export interface ConcentrationAnalysis {
  status: 'ok' | 'abstain';
  abstainReason: AbstainReason | null;
  abstainDetail: string | null;
  intentSummary: CommitIntentSummary;
  dedupe: Omit<DedupeResult, 'incidents'>;
  baselineDefectShare: number;
  requiredDefectShare: number;
  excludedNoiseTouches: number;
  files: FileConcentration[];
  modules: ModuleConcentration[];
}

export interface ConcentrationOptions {
  limit?: number;
  fileLocMap?: ReadonlyMap<string, number>;
  derivedFiles?: ReadonlySet<string>;
  shallow?: { isShallow: boolean; cutsIntoWindow: boolean; reason?: string | null };
  minCommits?: number;
  minClusterIncidents?: number;
}

const incMap = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
const addToSetMap = (m: Map<string, Set<string>>, k: string, v: string) => {
  let s = m.get(k);
  if (!s) {
    s = new Set<string>();
    m.set(k, s);
  }
  s.add(v);
};

function extractSharedIssueRefs(subject: string, body: string): string[] {
  const refs = new Set<string>();
  const trailingPr = /\((#\d+)\)\s*$/.exec(subject.trim())?.[1] ?? null;
  const combined = `${subject}\n${body}`;
  for (const m of combined.matchAll(/\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?|bug|issue|ticket|ref(?:s|erences?)?)\s+(#\d{2,})\b/gi)) {
    if (m[1]! !== trailingPr) refs.add(m[1]!);
  }
  const parenList = /\((#\d{2,}(?:\s*,\s*#\d{2,})+)\)/.exec(subject);
  if (parenList) {
    for (const m of parenList[1]!.matchAll(/#\d{2,}/g)) if (m[0] !== trailingPr) refs.add(m[0]);
  }
  return [...refs];
}

function domainTokens(subject: string): Set<string> {
  const clean = stripLeadingVersionPrefix(subject)
    .replace(CONVENTIONAL_PREFIX_RE, '')
    .replace(/\(#\d+(?:,\s*#\d+)*\)\s*$/, '')
    .toLowerCase();
  const out = new Set<string>();
  for (const tok of clean.split(/[^a-z0-9_]+/)) {
    if (tok.length < 3 || CHAIN_STOPWORDS.has(tok) || /^\d+$/.test(tok)) continue;
    out.add(tok.replace(/(?:ing|ed|es|s)$/, '') || tok);
  }
  return out;
}

function shareStrongSubjectOverlap(a: Set<string>, b: Set<string>): boolean {
  if (a.size < 2 || b.size < 2) return false;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter >= 3 || (inter >= 2 && inter / (a.size + b.size - inter) >= 0.35);
}

export function dedupeDefectIncidents(
  commits: readonly RawCommit[],
  derivedFiles?: ReadonlySet<string>,
): DedupeResult {
  const isEligible = (p: string) => isConcentrationProdFile(p) && !derivedFiles?.has(p);
  const items = commits
    .filter((c) => !c.isMerge && !MERGE_SUBJECT_RE.test(c.subject.trim()) && classifyCommitIntent(c.subject, c.body).isDefectFix)
    .map((c) => {
      const parsedTs = Date.parse(c.date);
      return {
        commit: c,
        shaLower: c.sha.toLowerCase(),
        normSubj: normalizeSubjectForMatch(c.subject),
        prodFiles: [...new Set(c.files.map((f) => normalizePosixPath(f.path)).filter(isEligible))],
        ts: Number.isFinite(parsedTs) ? parsedTs : null,
        issueRefs: extractSharedIssueRefs(c.subject, c.body),
        revertShas: [...c.body.matchAll(/\bthis reverts commit ([0-9a-f]{7,64})\b/gi)].map((m) => m[1]!.toLowerCase()),
        revertTitle: extractRevertTargetTitle(c.subject),
        tokens: domainTokens(c.subject),
      };
    })
    .filter((item) => item.prodFiles.length > 0);

  const n = items.length;
  if (n === 0) return { incidents: [], rawDefectCommits: 0, distinctIncidents: 0, collapsedChains: 0, dedupRatio: 1 };

  const parent = Array.from({ length: n }, (_, i) => i);
  const compMinTs = items.map((it) => it.ts);
  const compMaxTs = items.map((it) => it.ts);
  const reasons = Array.from({ length: n }, () => new Set<string>());
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x]!)));
  const union = (a: number, b: number, reason: string, maxSpanMs?: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) { reasons[ra]!.add(reason); return; }
    const lo = compMinTs[ra] === null ? compMinTs[rb]! : compMinTs[rb] === null ? compMinTs[ra]! : Math.min(compMinTs[ra]!, compMinTs[rb]!);
    const hi = compMaxTs[ra] === null ? compMaxTs[rb]! : compMaxTs[rb] === null ? compMaxTs[ra]! : Math.max(compMaxTs[ra]!, compMaxTs[rb]!);
    if (maxSpanMs !== undefined && lo !== null && hi !== null && hi - lo > maxSpanMs) return;
    const [keep, drop] = ra < rb ? [ra, rb] : [rb, ra];
    parent[drop] = keep;
    compMinTs[keep] = lo;
    compMaxTs[keep] = hi;
    for (const r of reasons[drop]!) reasons[keep]!.add(r);
    reasons[keep]!.add(reason);
  };

  const issueOwner = new Map<string, number>();
  const shaPrefixIndex = new Map<string, number[]>();
  const subjIndex = new Map<string, number[]>();
  const fileIndex = new Map<string, number[]>();
  const pushIndex = (map: Map<string, number[]>, key: string, idx: number) => {
    const list = map.get(key);
    if (list) list.push(idx);
    else map.set(key, [idx]);
  };
  for (let i = 0; i < n; i++) {
    const it = items[i]!;
    for (const ref of it.issueRefs) {
      const prev = issueOwner.get(ref);
      if (prev !== undefined) union(prev, i, `issue:${ref}`);
      else issueOwner.set(ref, i);
    }
    if (it.shaLower.length >= 7) pushIndex(shaPrefixIndex, it.shaLower.slice(0, 7), i);
    if (it.normSubj) pushIndex(subjIndex, it.normSubj, i);
    if (it.ts !== null) {
      for (const f of it.prodFiles) pushIndex(fileIndex, f, i);
    }
  }

  for (let i = 0; i < n; i++) {
    const a = items[i]!;
    for (const s of a.revertShas) {
      for (const j of shaPrefixIndex.get(s.slice(0, 7)) ?? []) {
        if (j !== i && items[j]!.shaLower.startsWith(s)) union(i, j, 'revert-link');
      }
    }
    if (a.revertTitle) {
      for (const j of subjIndex.get(a.revertTitle) ?? []) {
        if (j !== i) union(i, j, 'revert-link');
      }
    }
  }

  for (const list of fileIndex.values()) {
    if (list.length < 2) continue;
    list.sort((x, y) => (items[x]!.ts ?? 0) - (items[y]!.ts ?? 0));
    for (let k = 0; k < list.length; k++) {
      const i = list[k]!;
      const a = items[i]!;
      for (let m = k + 1; m < list.length; m++) {
        const j = list[m]!;
        const b = items[j]!;
        if (b.ts! - a.ts! > FOLLOWUP_CHAIN_MS) break;
        if (shareStrongSubjectOverlap(a.tokens, b.tokens)) {
          union(i, j, '72h-file-stem-chain', MAX_FOLLOWUP_SPAN_MS);
        }
      }
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const list = groups.get(r);
    if (list) list.push(i);
    else groups.set(r, [i]);
  }

  const incidents: DefectIncident[] = [...groups.entries()].map(([root, indices], idx) => {
    const members = indices.map((i) => items[i]!).sort((x, y) => compareIsoDatesDesc(x.commit.date, y.commit.date));
    const productionFiles = [...new Set(members.flatMap((m) => m.prodFiles))].sort();
    return {
      id: `INC-${idx + 1}`,
      shas: members.map((m) => m.commit.sha.slice(0, 10)),
      commitCount: members.length,
      productionFiles,
      modules: [...new Set(productionFiles.map(parentModule))].sort(),
      latestDate: members[0]!.commit.date,
      earliestDate: members[members.length - 1]!.commit.date,
      representativeSubject: members[0]!.commit.subject,
      linkedReasons: [...reasons[root]!].sort(),
    };
  });

  return {
    incidents,
    rawDefectCommits: n,
    distinctIncidents: incidents.length,
    collapsedChains: incidents.filter((inc) => inc.commitCount > 1).length,
    dedupRatio: Number((n / incidents.length).toFixed(2)),
  };
}

function computeNormalizedMetrics(
  distinctIncidents: number,
  rawDefectCommits: number,
  rawTouches: number,
  baselineDefectShare: number,
  loc: number | null,
): NormalizedConcentrationMetrics {
  const totalTouches = Math.max(rawTouches, 1);
  const defectShare = rawDefectCommits / totalTouches;
  const incidentsPerTouch = distinctIncidents / totalTouches;
  const enrichment = defectShare / Math.max(baselineDefectShare, 0.05);
  const shrunkShare = (rawDefectCommits + TOUCH_SMOOTHING_PRIOR * baselineDefectShare) / (totalTouches + TOUCH_SMOOTHING_PRIOR);
  const shrunkEnrich = shrunkShare / Math.max(baselineDefectShare, 0.05);
  const incidentsPerKloc =
    loc !== null ? Number((distinctIncidents / (Math.max(loc, MIN_KLOC_FLOOR_LINES) / 1000)).toFixed(2)) : null;
  const smoothedKloc = loc !== null ? distinctIncidents / ((loc + KLOC_SMOOTHING_PRIOR_LINES) / 1000) : 2;
  const score = Number((distinctIncidents * shrunkShare * Math.min(shrunkEnrich, 3.5) * Math.log2(1 + smoothedKloc)).toFixed(2));
  return {
    distinctIncidents,
    rawDefectCommits,
    totalTouches,
    defectShare: Number(defectShare.toFixed(3)),
    incidentsPerTouch: Number(incidentsPerTouch.toFixed(3)),
    enrichment: Number(enrichment.toFixed(2)),
    loc,
    incidentsPerKloc,
    score,
  };
}

export function analyzeDefectConcentrations(
  commits: readonly RawCommit[],
  options: ConcentrationOptions = {},
): ConcentrationAnalysis {
  const limit = options.limit ?? 10;
  const minCommits = options.minCommits ?? MIN_CONCENTRATION_COMMITS;
  const minClusterIncidents = options.minClusterIncidents ?? MIN_CLUSTER_INCIDENTS;
  const intentSummary = summarizeCommitIntents(commits);
  const derivedFiles = options.derivedFiles;
  const dedupe = dedupeDefectIncidents(commits, derivedFiles);

  const fileTouches = new Map<string, number>();
  const fileDefects = new Map<string, number>();
  const fileLatest = new Map<string, string>();
  const modTouches = new Map<string, number>();
  const modDefects = new Map<string, number>();
  let excludedNoiseTouches = 0;
  let prodTouchCommits = 0;
  let prodDefectCommits = 0;

  for (const c of commits) {
    if (c.isMerge || MERGE_SUBJECT_RE.test(c.subject.trim())) continue;
    const isFix = classifyCommitIntent(c.subject, c.body).isDefectFix;
    const prodSet = new Set<string>();
    const modSet = new Set<string>();
    for (const f of c.files) {
      const norm = normalizePosixPath(f.path);
      if (!isConcentrationProdFile(norm) || derivedFiles?.has(norm)) { excludedNoiseTouches += 1; continue; }
      prodSet.add(norm);
      modSet.add(parentModule(norm));
    }
    if (prodSet.size === 0) continue;
    prodTouchCommits += 1;
    if (isFix) prodDefectCommits += 1;
    for (const f of prodSet) {
      incMap(fileTouches, f);
      if (isFix) incMap(fileDefects, f);
      const prev = fileLatest.get(f);
      if (!prev || isNewerDate(c.date, prev)) fileLatest.set(f, c.date);
    }
    for (const m of modSet) {
      incMap(modTouches, m);
      if (isFix) incMap(modDefects, m);
    }
  }

  const baselineDefectShare = prodTouchCommits > 0 ? prodDefectCommits / prodTouchCommits : 0;
  const requiredDefectShare = Math.min(
    MAX_ENRICHMENT_SHARE_FLOOR,
    Math.max(MIN_FILE_DEFECT_SHARE, baselineDefectShare * MIN_BASELINE_ENRICHMENT),
  );

  const fileIncIds = new Map<string, Set<string>>();
  const fileSubjects = new Map<string, string[]>();
  const modIncIds = new Map<string, Set<string>>();
  const modFiles = new Map<string, Set<string>>();
  for (const inc of dedupe.incidents) {
    for (const f of inc.productionFiles) {
      addToSetMap(fileIncIds, f, inc.id);
      addToSetMap(modFiles, parentModule(f), f);
      const subs = fileSubjects.get(f) ?? [];
      if (subs.length < 3) subs.push(inc.representativeSubject);
      fileSubjects.set(f, subs);
    }
    for (const m of inc.modules) addToSetMap(modIncIds, m, inc.id);
  }

  const allFiles: FileConcentration[] = [...fileIncIds.entries()].map(([file, incSet]) => {
    const raw = fileDefects.get(file) ?? incSet.size;
    return {
      file,
      module: parentModule(file),
      latestDate: fileLatest.get(file) ?? '',
      sampleSubjects: fileSubjects.get(file) ?? [],
      ...computeNormalizedMetrics(incSet.size, raw, fileTouches.get(file) ?? raw, baselineDefectShare, options.fileLocMap?.get(file) ?? null),
    };
  });

  const qualifiedFiles = allFiles
    .filter((f) => f.distinctIncidents >= minClusterIncidents && f.defectShare >= requiredDefectShare)
    .sort((a, b) => b.score - a.score || b.distinctIncidents - a.distinctIncidents || a.file.localeCompare(b.file));

  const qualifiedModules: ModuleConcentration[] = [...modIncIds.entries()]
    .map(([mod, incSet]) => {
      const files = [...(modFiles.get(mod) ?? [])].sort();
      const raw = modDefects.get(mod) ?? incSet.size;
      const locs = files.map((f) => options.fileLocMap?.get(f)).filter((v): v is number => v !== undefined);
      const loc = locs.length > 0 ? locs.reduce((a, b) => a + b, 0) : null;
      return {
        module: mod,
        files,
        ...computeNormalizedMetrics(incSet.size, raw, modTouches.get(mod) ?? raw, baselineDefectShare, loc),
      };
    })
    .filter((m) => m.distinctIncidents >= minClusterIncidents && m.defectShare >= requiredDefectShare)
    .sort((a, b) => b.distinctIncidents - a.distinctIncidents || b.defectShare - a.defectShare || a.module.localeCompare(b.module));

  const base = {
    intentSummary,
    dedupe: {
      rawDefectCommits: dedupe.rawDefectCommits,
      distinctIncidents: dedupe.distinctIncidents,
      collapsedChains: dedupe.collapsedChains,
      dedupRatio: dedupe.dedupRatio,
    },
    baselineDefectShare: Number(baselineDefectShare.toFixed(3)),
    requiredDefectShare: Number(requiredDefectShare.toFixed(3)),
    excludedNoiseTouches,
  };
  const abstain = (abstainReason: AbstainReason, abstainDetail: string): ConcentrationAnalysis => ({
    status: 'abstain', abstainReason, abstainDetail: sanitizeRetroField(abstainDetail), ...base, files: [], modules: [],
  });

  if (options.shallow?.cutsIntoWindow) {
    return abstain('shallow_history', options.shallow.reason || 'shallow clone boundary cuts into window');
  }
  if (intentSummary.nonMergeCommits < minCommits) {
    return abstain('low_commit_sample', `${intentSummary.nonMergeCommits} non-merge commits < ${minCommits} minimum`);
  }
  if (intentSummary.fixRatioStatus === 'unknown') {
    return abstain(
      'unclassified_history',
      `0 detected fixes with ${intentSummary.unclassifiableCommits}/${intentSummary.nonMergeCommits} non-merge commits unclassifiable`,
    );
  }
  const maxInc = allFiles.reduce((m, f) => Math.max(m, f.distinctIncidents), 0);
  if (maxInc < minClusterIncidents) {
    return abstain('low_incident_count', `top file has ${maxInc} distinct incident(s) < ${minClusterIncidents} minimum`);
  }
  if (qualifiedFiles.length === 0) {
    const top = [...allFiles].sort((a, b) => b.distinctIncidents - a.distinctIncidents)[0]!;
    return abstain(
      'unseparated_churn',
      `top recurring file ${top.file} fix_share=${Math.round(top.defectShare * 100)}% < ${Math.round(requiredDefectShare * 100)}% threshold (looks like feature churn)`,
    );
  }

  return { status: 'ok', abstainReason: null, abstainDetail: null, ...base, files: qualifiedFiles.slice(0, limit), modules: qualifiedModules.slice(0, limit) };
}
