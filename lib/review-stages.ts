/**
 * review-stages — decoupled exact-tree review stage tracking and single-stage resume.
 *
 * Functional/correctness stages (testing, correctness, edge cases) and mandatory security/voice
 * stages bind independently to the exact HEAD^{tree} + clean working tree they reviewed:
 *   - Bound functional results stay valid on the exact unchanged tree even while a mandatory
 *     security or voice stage is incomplete (so a single-stage resume does not re-run them).
 *   - Overall review stays explicitly INCOMPLETE (review_complete=false) whenever any mandatory
 *     stage is incomplete, stale, cancelled, unavailable, mismatched, or unjudged.
 *   - Any tree edit (HEAD^{tree} change or tracked uncommitted working-tree change) immediately
 *     invalidates all previously bound stages (zero stale credit).
 *   - Single-stage resume refuses on a stale or dirty tree (STAGE_RESUME_STALE_TREE) and never
 *     substitutes a lighter or docs-only brief for a mandatory security stage.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkoutTree } from './review-brief';
import { activeBlocked, readLedger, readerKey, roleOf, verify, type LedgerEvent, type ReviewBlockedRecord, type VerifyRow } from './review-ledger';
import { parsePassDir } from './review-ledger-id';
import { manifestPath, readManifest, type Manifest, type PassReader } from './review-pass';
import { resolveBaseBranch } from './ship-policy';
import {
  isWorkdirClean,
  validateStagesForReceipt,
  type ReviewStagesReport,
  type StageLane,
  type StageState,
  type StageStatus,
  type StageTreeCarryChecker,
  type StageTreeCarryContext,
  type StageTreeCarryResult,
} from './review-stages-validate';

export {
  isWorkdirClean,
  validateStagesForReceipt,
  type ReviewStagesReport,
  type StageLane,
  type StageState,
  type StageStatus,
  type StageTreeCarryChecker,
  type StageTreeCarryContext,
  type StageTreeCarryResult,
};

export function laneOfReader(reader: string, role?: string, hasTargetedClasses = false): StageLane {
  const r = role ?? roleOf(reader);
  if (r === 'red-team' || r === 'targeted') return 'security';
  if (r === 'specialist' && (reader === 'specialist/security' || reader.startsWith('specialist/security#'))) return 'security';
  if (r === 'adversarial-native' && hasTargetedClasses) return 'security';
  if (r === 'adversarial-native' || r === 'outside-voice') return 'voices';
  return 'functional';
}

function stageOfRole(role: string): string {
  if (role === 'red-team') return 'red-team';
  if (role === 'adversarial-native' || role === 'outside-voice' || role === 'targeted') return 'voices';
  return 'specialists';
}

function guidanceFor(stage: Pick<StageState, 'reader' | 'lane' | 'status' | 'reason'>, expectedTree: string | null): { owner: string; action: string } {
  const shortTree = expectedTree ? expectedTree.slice(0, 12) : 'current';
  if (stage.status === 'stale') {
    return {
      owner: 'lane',
      action: stage.reason === 'dirty_working_tree'
        ? 'commit or revert tracked working-tree edits, then start a fresh review pass on the committed tree'
        : `tree changed since binding (zero stale credit); start a fresh review pass on tree ${shortTree}`,
    };
  }
  if (stage.reason === 'pre_dispatch_incompatible' || stage.reason === 'returned_refusal') {
    return {
      owner: 'owner',
      action: stage.reason === 'pre_dispatch_incompatible'
        ? 'escalate to owner for brief or scope repair (do not edit, retry, or reroute)'
        : 'escalate to owner for refused review (do not edit, retry, or reroute)',
    };
  }
  if (stage.reason === 'provider_refused' && stage.lane === 'voices' && stage.reader.startsWith('outside-voice')) {
    return {
      owner: 'lane-or-captain',
      action: `route refused outside-voice ${stage.reader} through the bounded retry chain via gstack-review-dispatch retry --manifest <manifest> --reader ${stage.reader} --error-file <error-file>, or escalate to Captain if the chain is exhausted`,
    };
  }
  const providerBlocked = stage.reason === 'unavailable' || stage.reason === 'provider_refused' || stage.reason === 'cancelled';
  if (providerBlocked && (stage.lane === 'security' || stage.lane === 'voices')) {
    return {
      owner: 'lane-or-captain',
      action: `resume mandatory stage ${stage.reader} once on unchanged tree ${shortTree} via gstack-review-dispatch resume --manifest <manifest> --reader ${stage.reader}, or escalate to Captain if all eligible reviewers are blocked`,
    };
  }
  return {
    owner: 'lane',
    action: `complete mandatory stage ${stage.reader} on unchanged tree ${shortTree} via gstack-review-dispatch resume --manifest <manifest> --reader ${stage.reader}`,
  };
}

interface ReaderEvidence {
  render: LedgerEvent;
  brief?: VerifyRow;
  output?: VerifyRow;
  blocked?: ReviewBlockedRecord;
  outsideReason?: string;
  fetchViolation: boolean;
  sameFamily: boolean;
  judgeBad: boolean;
  judgeMissing: boolean;
  episode: number;
  quarantined: boolean;
  priorQuarantinedAttempts: number;
  inPassDir: boolean;
}

const RERUN_READER_SUFFIX = /^(.+)#([2-9]\d*)$/;

function parseRerunReader(reader: string): { base: string; attempt: number } | null {
  const m = RERUN_READER_SUFFIX.exec(reader);
  if (!m) return null;
  return { base: m[1]!, attempt: Number(m[2]!) };
}

function resolveReaderEvidence(
  reader: string,
  planned: PassReader | undefined,
  byReader: ReadonlyMap<string, PassReader>,
  episodesByReader: ReadonlyMap<string, readonly ReaderEvidence[]>,
): ReaderEvidence | undefined {
  const exact = episodesByReader.get(reader)?.at(-1);
  if (exact) return exact;

  const rerun = parseRerunReader(reader);
  if (!rerun) return undefined;
  const requiredAttempt = Math.max(
    rerun.attempt,
    typeof planned?.attempt === 'number' && Number.isInteger(planned.attempt) && planned.attempt >= 2 ? planned.attempt : 2,
  );
  if (planned?.role && readerKey(planned.role, planned.name, planned.slice) !== rerun.base) return undefined;

  const baseEpisodes = episodesByReader.get(rerun.base);
  if (!baseEpisodes?.length) return undefined;

  const priorManifest = byReader.get(rerun.base);
  const requirePriorQuarantine = Boolean(priorManifest?.quarantined) || baseEpisodes.some(ep => ep.quarantined);
  const candidate = baseEpisodes.at(-1)!;
  if (candidate.episode < requiredAttempt) return undefined;
  if (requirePriorQuarantine && candidate.priorQuarantinedAttempts < requiredAttempt - 1) return undefined;
  if (!requirePriorQuarantine) {
    const earlier = baseEpisodes.slice(0, -1);
    const priorWasVoided = earlier.some(ep =>
      ep.brief?.status === 'SUPERSEDED'
      || ep.brief?.status === 'CANCELLED'
      || ep.brief?.status === 'QUARANTINED'
      || ep.brief?.status === 'MISMATCH'
      || ep.brief?.status === 'NOT_COLLECTED'
      || ep.output?.status === 'VOIDED'
      || ep.output?.status === 'SUPERSEDED'
      || ep.output?.status === 'NOT_REVIEWED',
    );
    if (!priorWasVoided) return undefined;
  }
  if (planned?.sha256 && typeof candidate.render.sha256 === 'string' && candidate.render.sha256 !== planned.sha256) {
    return undefined;
  }
  return candidate;
}

function collectLedgerEvidence(ledgerFile: string, inPassDir: boolean): Map<string, ReaderEvidence[]> {
  const events = readLedger(ledgerFile);
  if (!events.length) return new Map();
  const v = verify(ledgerFile);
  const fetchViolations = new Set(v.rows.filter(r => r.kind === 'FETCH' && r.status === 'VIOLATION').map(r => r.reader));
  const sameFamilyReaders = new Set(v.rows.filter(r => r.kind === 'OUTSIDE' && r.status === 'SAME_FAMILY').map(r => r.reader));
  const judgeRow = v.rows.find(r => r.kind === 'JUDGE');
  const judgeBad = !!judgeRow && (judgeRow.status === 'REJECTED' || judgeRow.status === 'MISMATCH');
  const judgeMissing = !!judgeRow && judgeRow.status === 'MISSING';
  const blockedByReader = new Map<string, ReviewBlockedRecord>();
  for (const b of v.blocked) blockedByReader.set(b.reader, b);

  const renders = events.flatMap((e, i) => (e.event === 'rendered' ? [i] : []));
  const byReader = new Map<string, ReaderEvidence[]>();
  const maxQuarantinedByReader = new Map<string, number>();
  for (let n = 0; n < renders.length; n++) {
    const at = renders[n]!;
    const render = events[at]!;
    const reader = String(render.reader);
    const next = renders.slice(n + 1).find(j => events[j]!.reader === reader) ?? events.length;
    const nth = renders.slice(0, n + 1).filter(j => events[j]!.reader === reader).length;
    const label = nth > 1 ? `${reader}@${nth}` : reader;
    const brief = v.rows.filter(r => r.kind === 'BRIEF' && r.reader === label).at(-1);
    const output = v.rows.filter(r => r.kind === 'OUTPUT' && r.reader === label).at(-1);
    const blocked = blockedByReader.get(reader);
    const inside = events.slice(at + 1, next).filter(e => e.reader === reader);
    const insideOutputs = inside.filter(e => e.event === 'output');
    const lastOut = insideOutputs.at(-1);
    const outsideReason = typeof lastOut?.unavailable === 'string' ? lastOut.unavailable : typeof lastOut?.outside_reason === 'string' ? lastOut.outside_reason : undefined;
    const passName = typeof render.pass === 'string' ? render.pass : undefined;
    const stageName = typeof render.stage === 'string' ? render.stage : undefined;
    const fetchViolation = !!passName && !!stageName && [...fetchViolations].some(k => k.startsWith(`${passName}/${stageName}#`));
    const priorQuarantinedAttempts = maxQuarantinedByReader.get(reader) ?? 0;
    const quarantineEvent = inside.find(e => e.event === 'quarantined');
    const quarantined = !!quarantineEvent;
    if (quarantineEvent) {
      const qAttempt = typeof quarantineEvent.attempt === 'number' && Number.isInteger(quarantineEvent.attempt) && quarantineEvent.attempt >= 1
        ? quarantineEvent.attempt
        : priorQuarantinedAttempts + 1;
      maxQuarantinedByReader.set(reader, Math.max(priorQuarantinedAttempts, qAttempt));
    }
    const list = byReader.get(reader) ?? [];
    list.push({
      render,
      brief,
      output,
      ...(blocked ? { blocked } : {}),
      outsideReason,
      fetchViolation,
      sameFamily: sameFamilyReaders.has(reader),
      judgeBad,
      judgeMissing,
      episode: nth,
      quarantined,
      priorQuarantinedAttempts,
      inPassDir,
    });
    byReader.set(reader, list);
  }
  return byReader;
}

function canonicalPath(filePath: string): string {
  const abs = path.resolve(filePath);
  try { return fs.realpathSync(abs); } catch { return abs; }
}

interface DuplicatePassSlot {
  key: string;
  pass: number;
  voices: boolean;
  files: Set<string>;
  dirs: Set<string>;
  names: Set<string>;
}

function findDuplicatePassSlots(ledgers: readonly string[]): {
  slots: DuplicatePassSlot[];
  collidingFiles: Set<string>;
  collidingDirs: Set<string>;
} {
  const bySlot = new Map<string, DuplicatePassSlot>();
  for (const lf of ledgers) {
    const absFile = path.resolve(lf);
    const dirPath = path.dirname(absFile);
    const dirName = path.basename(dirPath);
    const parsed = parsePassDir(dirName);
    if (!parsed) continue;
    const key = `${parsed.pass}:${parsed.voices ? 'voices' : 'pass'}`;
    const slot = bySlot.get(key) ?? {
      key,
      pass: parsed.pass,
      voices: parsed.voices,
      files: new Set<string>(),
      dirs: new Set<string>(),
      names: new Set<string>(),
    };
    slot.files.add(canonicalPath(absFile));
    slot.dirs.add(canonicalPath(dirPath));
    slot.names.add(dirName);
    bySlot.set(key, slot);
  }
  const slots = [...bySlot.values()].filter(s => s.files.size > 1);
  const collidingFiles = new Set<string>(slots.flatMap(s => [...s.files]));
  const collidingDirs = new Set<string>(slots.flatMap(s => [...s.dirs]));
  return { slots, collidingFiles, collidingDirs };
}

function readSiblingManifest(ledgerFile: string): Manifest | null {
  const mf = manifestPath(path.dirname(path.resolve(ledgerFile)));
  if (!fs.existsSync(mf)) return null;
  return readManifest(mf);
}

interface ClassifiedLedger {
  file: string;
  canonical: string;
  dirName: string;
  parsed: ReturnType<typeof parsePassDir>;
  hasRenders: boolean;
  hasManifestReaders: boolean;
  hasActivity: boolean;
  fixCheck: boolean;
  targetedOnly: boolean;
  isPrimaryPass: boolean;
  isVoicesPass: boolean;
}

function ledgerScopeFlags(events: readonly LedgerEvent[], manifestReaders: readonly PassReader[]): { fixCheck: boolean; targetedOnly: boolean } {
  const activeManifest = manifestReaders.filter(r => !r.prompt_file);
  const hasManifest = activeManifest.length > 0;
  const readerEvents = events.filter(e => e.event === 'rendered' || e.event === 'sent' || e.event === 'output');
  const allEventsFixCheck = readerEvents.length > 0 && readerEvents.every(e => typeof e.reader === 'string' && roleOf(e.reader) === 'fix-check');
  const allManifestFixCheck = !hasManifest || activeManifest.every(r => r.role === 'fix-check' || roleOf(r.reader) === 'fix-check');
  const fixCheck = (allEventsFixCheck && allManifestFixCheck) || (!readerEvents.length && hasManifest && allManifestFixCheck);
  const allEventsTargeted = readerEvents.length > 0 && readerEvents.every(e => typeof e.reader === 'string' && roleOf(e.reader) === 'targeted');
  const allManifestTargeted = !hasManifest || activeManifest.every(r => r.role === 'targeted' || roleOf(r.reader) === 'targeted');
  const targetedOnly = (allEventsTargeted && allManifestTargeted) || (!readerEvents.length && hasManifest && allManifestTargeted);
  return { fixCheck, targetedOnly };
}

function classifyLedgerForStages(file: string): ClassifiedLedger {
  const absFile = path.resolve(file);
  const canonical = canonicalPath(absFile);
  const dirName = path.basename(path.dirname(absFile));
  const parsed = parsePassDir(dirName);
  const events = readLedger(file);
  const manifest = readSiblingManifest(file);
  const manifestLedgerMatches = !manifest || canonicalPath(manifest.ledger) === canonical;
  const manifestReaders = (manifest?.readers ?? []).filter(r => !r.prompt_file);
  const hasRenders = events.some(e => e.event === 'rendered');
  const hasManifestReaders = manifestReaders.length > 0 || (manifest !== null && !manifestLedgerMatches);
  const hasActivity = hasRenders || hasManifestReaders || events.some(e => e.event === 'output' || e.event === 'sent');
  const { fixCheck, targetedOnly } = ledgerScopeFlags(events, manifestLedgerMatches ? manifestReaders : []);
  const isPrimaryPass = parsed !== null && !parsed.voices && !fixCheck && !targetedOnly;
  const isVoicesPass = parsed !== null && parsed.voices;
  return {
    file,
    canonical,
    dirName,
    parsed,
    hasRenders,
    hasManifestReaders,
    hasActivity,
    fixCheck,
    targetedOnly,
    isPrimaryPass,
    isVoicesPass,
  };
}
function latestPassGroup(files: readonly string[]): { active: string[]; orphanVoices: string[] } {
  const classified = files.map(classifyLedgerForStages);
  const stageActive = classified.filter(c => c.hasRenders || c.hasManifestReaders);
  if (!stageActive.length) return { active: [], orphanVoices: [] };
  const primaryNums = stageActive.filter(c => c.isPrimaryPass).map(c => c.parsed!.pass);
  const voicesNums = stageActive.filter(c => c.isVoicesPass).map(c => c.parsed!.pass);
  const hasPrimary = primaryNums.length > 0;
  const maxPrimaryPass = hasPrimary ? Math.max(...primaryNums) : -1;
  const maxTargetedPass = stageActive.reduce(
    (m, c) => (c.parsed !== null && !c.isVoicesPass && c.targetedOnly && (!hasPrimary || c.parsed.pass >= maxPrimaryPass) ? Math.max(m, c.parsed.pass) : m),
    -1,
  );
  const maxFixCheckPass = stageActive.reduce(
    (m, c) => (c.parsed !== null && !c.isVoicesPass && c.fixCheck && (!hasPrimary || c.parsed.pass >= maxPrimaryPass) ? Math.max(m, c.parsed.pass) : m),
    -1,
  );
  const hasNonVoicePass = hasPrimary || maxTargetedPass >= 0 || maxFixCheckPass >= 0;
  const maxVoicesOnlyPass = !hasNonVoicePass && voicesNums.length ? Math.max(...voicesNums) : -1;
  if (!hasNonVoicePass && maxVoicesOnlyPass < 0) {
    return { active: stageActive.map(c => c.file), orphanVoices: [] };
  }
  const selectedCanonicals = new Set<string>();
  const active: string[] = [];
  const addActive = (c: ClassifiedLedger) => {
    if (selectedCanonicals.has(c.canonical)) return;
    selectedCanonicals.add(c.canonical);
    active.push(c.file);
  };
  for (const c of stageActive) {
    if (
      c.parsed === null
      || (!c.isVoicesPass && c.targetedOnly && c.parsed.pass === maxTargetedPass)
      || (!c.isVoicesPass && c.fixCheck && c.parsed.pass === maxFixCheckPass)
      || (hasPrimary && !c.targetedOnly && !c.fixCheck && c.parsed.pass === maxPrimaryPass)
      || (hasPrimary && c.isVoicesPass && c.parsed.pass === maxPrimaryPass)
      || (!hasNonVoicePass && c.isVoicesPass && c.parsed.pass === maxVoicesOnlyPass)
    ) addActive(c);
  }
  for (const c of classified) {
    if (!c.hasActivity || c.parsed === null) continue;
    if (hasPrimary && c.parsed.pass === maxPrimaryPass) addActive(c);
    else if (!c.isVoicesPass && maxTargetedPass >= 0 && c.parsed.pass === maxTargetedPass && (!hasPrimary || maxTargetedPass > maxPrimaryPass)) addActive(c);
    else if (!c.isVoicesPass && maxFixCheckPass >= 0 && c.parsed.pass === maxFixCheckPass && (!hasPrimary || maxFixCheckPass > maxPrimaryPass)) addActive(c);
    else if (!hasNonVoicePass && c.isVoicesPass && c.parsed.pass === maxVoicesOnlyPass) addActive(c);
  }
  const orphanVoices = hasPrimary
    ? stageActive.filter(c => c.isVoicesPass && c.parsed!.pass > maxPrimaryPass).map(c => c.file)
    : hasNonVoicePass
      ? stageActive.filter(c => c.isVoicesPass).map(c => c.file)
      : [];
  return { active, orphanVoices };
}

/** Readers whose same-role superseded_by chain resolves to an active planned reader (fail closed on dangling, cyclic, or cross-role links). */
function supersededCoveredReaders(byReader: ReadonlyMap<string, PassReader>, plannedByReader: ReadonlyMap<string, PassReader>): Map<string, string> {
  const covered = new Map<string, string>();
  for (const [reader, r] of byReader) {
    if (!r.superseded_by) continue;
    const baseRole = r.role ?? roleOf(reader);
    const seen = new Set<string>([reader]);
    let prev = reader;
    let cur: string | undefined = r.superseded_by;
    while (cur && !seen.has(cur)) {
      const curRec = byReader.get(cur);
      if (!curRec) break;
      const curRole = curRec.role ?? roleOf(cur);
      const prevBase = parseRerunReader(prev)?.base ?? prev;
      const curRerunBase = parseRerunReader(cur)?.base;
      const validLink = curRole === baseRole && (curRec.retry_of === prev || curRerunBase === prev || curRerunBase === prevBase);
      if (!validLink) break;
      if (plannedByReader.has(cur)) { covered.set(reader, cur); break; }
      seen.add(cur);
      prev = cur;
      cur = curRec.superseded_by;
    }
  }
  return covered;
}

interface ManifestEntry {
  manifest: Manifest;
  siblingLedger?: string;
  manifestDir?: string;
}
interface ReaderLedgerSource {
  source: string;
  dirName: string;
  pass: number | null;
  voicesDir: boolean;
  targetedOnly: boolean;
  episodes: ReaderEvidence[];
}

function resolveSupersededTargetedSource(
  reader: string,
  sources: readonly ReaderLedgerSource[],
  currentTree: string | null,
): { winner: ReaderLedgerSource; superseded: ReaderLedgerSource } | null {
  if (sources.length !== 2 || roleOf(reader) !== 'targeted') return null;
  if (!sources.every(s => (typeof s.episodes.at(-1)?.render.role === 'string' ? s.episodes.at(-1)!.render.role : roleOf(reader)) === 'targeted')) return null;
  const rechecks = sources.filter(s => s.targetedOnly && !s.voicesDir);
  const priors = sources.filter(s => !s.targetedOnly || s.voicesDir);
  if (rechecks.length !== 1 || priors.length !== 1) return null;
  const recheck = rechecks[0]!;
  const prior = priors[0]!;
  if (prior.episodes.some(ep => Boolean(ep.blocked || ep.brief?.status === 'BLOCKED'))) return null;
  const priorEv = prior.episodes.at(-1)!;
  if (
    priorEv.brief?.status !== 'MATCH'
    || priorEv.output?.status !== 'MATCH'
    || priorEv.fetchViolation
    || priorEv.sameFamily
    || priorEv.blocked
    || priorEv.judgeBad
    || priorEv.judgeMissing
  ) return null;
  const recheckEv = recheck.episodes.at(-1)!;
  const priorMs = typeof priorEv.render.at === 'string' ? Date.parse(priorEv.render.at) : NaN;
  const recheckMs = typeof recheckEv.render.at === 'string' ? Date.parse(recheckEv.render.at) : NaN;
  const bothTimed = Number.isFinite(priorMs) && Number.isFinite(recheckMs);
  if (recheck.pass !== null && prior.pass !== null) {
    if (recheck.pass <= prior.pass) return null;
    if (bothTimed && recheckMs < priorMs) return null;
    return { winner: recheck, superseded: prior };
  }
  const newerByTime = bothTimed && recheckMs > priorMs;
  const priorTree = typeof priorEv.render.tree === 'string' ? priorEv.render.tree : null;
  const recheckTree = typeof recheckEv.render.tree === 'string' ? recheckEv.render.tree : null;
  const newerByCurrentTree = (!bothTimed || recheckMs === priorMs) && Boolean(currentTree && recheckTree === currentTree && priorTree !== currentTree);
  if (!newerByTime && !newerByCurrentTree) return null;
  return { winner: recheck, superseded: prior };
}

function evaluateFromSources(opts: {
  ledgers: readonly string[];
  manifests: readonly ManifestEntry[];
  currentTree: string | null;
  workdirClean: boolean;
  carry?: StageTreeCarryContext;
  orphanVoices?: readonly string[];
}): ReviewStagesReport {
  const { slots: duplicateSlots, collidingFiles, collidingDirs } = findDuplicatePassSlots(opts.ledgers);
  const episodesByReader = new Map<string, ReaderEvidence[]>();
  const sourcesByReader = new Map<string, ReaderLedgerSource[]>();
  const seenLedgers = new Set<string>();
  const stages: StageState[] = [];
  const carryCache = new Map<string, StageTreeCarryResult>();
  const checkCarry = (renderTree: string, readerRole?: string): StageTreeCarryResult => {
    const roleKey = readerRole === 'targeted' ? 'targeted' : '';
    const key = `${renderTree}\0${roleKey}`;
    const cached = carryCache.get(key);
    if (cached) return cached;
    const res = opts.carry && opts.currentTree
      ? opts.carry.checkCarry({ ...opts.carry, ...(roleKey ? { readerRole: roleKey } : {}), recordedTree: renderTree, expectedTree: opts.currentTree, workdirClean: opts.workdirClean })
      : { ok: false as const, reason: 'tree_changed' };
    carryCache.set(key, res);
    return res;
  };
  const emitBlockedOrStale = (reader: string, episodes: readonly ReaderEvidence[], planned?: PassReader): { blocked: boolean; stale: boolean } => {
    const blockedEv = episodes.find(ep => Boolean(ep.blocked || ep.brief?.status === 'BLOCKED'));
    const latestEv = episodes.at(-1)!;
    const ev = blockedEv ?? latestEv;
    const role = planned?.role ?? (typeof ev.render.role === 'string' ? ev.render.role : roleOf(reader));
    const hasTargeted = Boolean(planned?.classes?.length || (Array.isArray(ev.render.classes) && ev.render.classes.length));
    const lane = laneOfReader(reader, role, hasTargeted);
    const stage = planned?.stage ?? (typeof ev.render.stage === 'string' ? ev.render.stage : stageOfRole(role));
    const briefProfile = planned?.brief_profile ?? (typeof ev.render.brief_profile === 'string' ? ev.render.brief_profile : undefined);
    const renderTree = typeof ev.render.tree === 'string' ? ev.render.tree : null;
    const renderedSha = typeof ev.render.sha256 === 'string' ? ev.render.sha256 : undefined;
    let blocked = false;
    let stale = false;
    if (blockedEv) {
      blocked = true;
      const reason = blockedEv.blocked ? blockedEv.blocked.kind : 'pre_dispatch_incompatible';
      const base: StageState = {
        reader, stage, role, lane, mandatory: true, status: 'incomplete', tree: renderTree, reason,
        ...(briefProfile ? { brief_profile: briefProfile } : {}),
        ...(renderedSha ? { rendered_sha256: renderedSha } : {}),
      };
      stages.push({ ...base, ...guidanceFor(base, opts.currentTree) });
    }
    if (!opts.workdirClean) {
      stale = true;
      const base: StageState = {
        reader, stage, role, lane, mandatory: true, status: 'stale', tree: renderTree, reason: 'dirty_working_tree',
        ...(briefProfile ? { brief_profile: briefProfile } : {}),
        ...(renderedSha ? { rendered_sha256: renderedSha } : {}),
      };
      stages.push({ ...base, ...guidanceFor(base, opts.currentTree) });
    } else if (!opts.currentTree || !renderTree || (renderTree !== opts.currentTree && !checkCarry(renderTree, role)?.ok)) {
      stale = true;
      const base: StageState = {
        reader, stage, role, lane, mandatory: true, status: 'stale', tree: renderTree, reason: renderTree ? 'tree_changed' : 'missing_tree_binding',
        ...(briefProfile ? { brief_profile: briefProfile } : {}),
        ...(renderedSha ? { rendered_sha256: renderedSha } : {}),
      };
      stages.push({ ...base, ...guidanceFor(base, opts.currentTree) });
    }
    return { blocked, stale };
  };

  const validManifests: Array<{ manifest: Manifest; ledger: string; dir: string; pass: number | null; voices: boolean }> = [];
  const manifestReadersByLedger = new Map<string, PassReader[]>();
  const mismatchedManifests: Array<{ dirName: string; expected: string; actual: string }> = [];
  for (const entry of opts.manifests) {
    const m = entry.manifest;
    const manifestLedger = canonicalPath(m.ledger);
    const actualDir = entry.manifestDir ?? canonicalPath(path.dirname(path.resolve(m.ledger)));
    const actualLedger = entry.siblingLedger ?? manifestLedger;
    if (collidingFiles.has(actualLedger) || collidingDirs.has(actualDir) || collidingFiles.has(manifestLedger)) continue;
    if (entry.siblingLedger && manifestLedger !== entry.siblingLedger) {
      mismatchedManifests.push({ dirName: path.basename(actualDir), expected: entry.siblingLedger, actual: manifestLedger });
      continue;
    }
    const parsedDir = parsePassDir(path.basename(actualDir));
    validManifests.push({ manifest: m, ledger: actualLedger, dir: actualDir, pass: parsedDir?.pass ?? null, voices: Boolean(parsedDir?.voices) });
    const list = manifestReadersByLedger.get(actualLedger) ?? [];
    list.push(...m.readers);
    manifestReadersByLedger.set(actualLedger, list);
  }

  const blockedSlotKeys = new Set<string>();
  let anyPassDir = duplicateSlots.length > 0;
  let anyJudgeBad = false;
  let anyJudgeMissing = false;
  let anyOutput = false;
  for (const lf of opts.ledgers) {
    const absFile = path.resolve(lf);
    const canonical = canonicalPath(absFile);
    if (seenLedgers.has(canonical)) continue;
    seenLedgers.add(canonical);
    const dirPath = path.dirname(absFile);
    const dirName = path.basename(dirPath);
    const parsed = parsePassDir(dirName);
    if (collidingFiles.has(canonical)) {
      const slotKey = parsed ? `${parsed.pass}:${parsed.voices ? 'voices' : 'pass'}` : '';
      for (const [reader, episodes] of collectLedgerEvidence(lf, true)) {
        const res = emitBlockedOrStale(reader, episodes);
        if (res.blocked && slotKey) blockedSlotKeys.add(slotKey);
      }
      continue;
    }
    const rawEvents = readLedger(lf);
    const siblingMf = readSiblingManifest(lf);
    const fallbackReaders = siblingMf && canonicalPath(siblingMf.ledger) === canonical ? siblingMf.readers : [];
    const scopeFlags = ledgerScopeFlags(rawEvents, manifestReadersByLedger.get(canonical) ?? fallbackReaders);
    const isPassDir = parsed !== null && !scopeFlags.targetedOnly && !scopeFlags.fixCheck;
    if (isPassDir) anyPassDir = true;
    const map = collectLedgerEvidence(lf, isPassDir);
    for (const [reader, episodes] of map) {
      const list = sourcesByReader.get(reader) ?? [];
      list.push({ source: canonical, dirName, pass: parsed?.pass ?? null, voicesDir: Boolean(parsed?.voices), targetedOnly: scopeFlags.targetedOnly, episodes });
      sourcesByReader.set(reader, list);
      if (list.length === 1) episodesByReader.set(reader, episodes);
      const ev = episodes.at(-1)!;
      if (ev.judgeBad) anyJudgeBad = true;
      if (ev.judgeMissing) anyJudgeMissing = true;
      if (ev.output) anyOutput = true;
    }
  }

  const supersededPriorSources = new Map<string, { source: string; pass: number | null; voicesDir: boolean }>();
  for (const [reader, sources] of sourcesByReader) {
    if (sources.length <= 1) continue;
    const resolved = resolveSupersededTargetedSource(reader, sources, opts.currentTree);
    if (!resolved) continue;
    sourcesByReader.set(reader, [resolved.winner]);
    episodesByReader.set(reader, resolved.winner.episodes);
    supersededPriorSources.set(reader, { source: resolved.superseded.source, pass: resolved.superseded.pass, voicesDir: resolved.superseded.voicesDir });
  }

  const voicesSupersededByPass = new Set<string>();
  for (const vm of validManifests) {
    if (!vm.voices || vm.pass === null) continue;
    for (const r of vm.manifest.readers) {
      if (r.prompt_file || (!r.quarantined && !r.superseded_by)) continue;
      if (stageOfRole(r.role ?? roleOf(r.reader)) === 'voices') {
        voicesSupersededByPass.add(`${vm.pass}\0${r.reader}`);
      }
    }
  }

  const byReader = new Map<string, PassReader>();
  const plannedByReader = new Map<string, PassReader>();
  const plannedManifestsByReader = new Map<string, Array<{ ledger: string; pass: number | null }>>();
  for (const vm of validManifests) {
    for (const r of vm.manifest.readers) {
      if (r.prompt_file) continue;
      const rerunBase = parseRerunReader(r.reader)?.base;
      const sup = supersededPriorSources.get(r.reader) ?? (rerunBase ? supersededPriorSources.get(rerunBase) : undefined);
      if (sup && (sup.source === vm.ledger || (sup.voicesDir && sup.pass !== null && vm.pass === sup.pass && !vm.voices))) continue;
      if (!vm.voices && vm.pass !== null && voicesSupersededByPass.has(`${vm.pass}\0${r.reader}`)) continue;
      byReader.set(r.reader, r);
      if (r.quarantined || r.superseded_by) continue;
      plannedByReader.set(r.reader, r);
      const pms = plannedManifestsByReader.get(r.reader) ?? [];
      pms.push({ ledger: vm.ledger, pass: vm.pass });
      plannedManifestsByReader.set(r.reader, pms);
    }
  }

  const supersededCovered = supersededCoveredReaders(byReader, plannedByReader);
  const rerunCoveredBases = new Map<string, string>();
  for (const pr of plannedByReader.keys()) {
    const rerun = parseRerunReader(pr);
    if (rerun && !byReader.has(rerun.base)) rerunCoveredBases.set(rerun.base, pr);
  }
  const checkCoveredBaseSources = (baseReader: string, targetReader: string) => {
    const baseSources = sourcesByReader.get(baseReader) ?? [];
    if (!baseSources.length) return;
    const targetLedgers = new Set<string>([
      ...(plannedManifestsByReader.get(targetReader) ?? []).map(pm => pm.ledger),
      ...(sourcesByReader.get(targetReader) ?? []).map(s => s.source),
    ]);
    const foreignSources = targetLedgers.size ? baseSources.filter(s => !targetLedgers.has(s.source)) : [];
    const basePlan = byReader.get(baseReader);
    if (foreignSources.length > 0) {
      let anyBlocked = false;
      for (const s of [...foreignSources, ...(sourcesByReader.get(targetReader) ?? [])]) {
        const res = emitBlockedOrStale(baseReader, s.episodes, basePlan);
        if (res.blocked) anyBlocked = true;
      }
      const firstEv = foreignSources[0]!.episodes.at(-1)!;
      const role = basePlan?.role ?? (typeof firstEv.render.role === 'string' ? firstEv.render.role : roleOf(baseReader));
      const hasTargeted = Boolean(basePlan?.classes?.length || (Array.isArray(firstEv.render.classes) && firstEv.render.classes.length));
      const lane = laneOfReader(baseReader, role, hasTargeted);
      const stage = basePlan?.stage ?? (typeof firstEv.render.stage === 'string' ? firstEv.render.stage : stageOfRole(role));
      const dirs = [...new Set([...baseSources, ...(sourcesByReader.get(targetReader) ?? [])].map(s => s.dirName))].sort().join(', ');
      stages.push({
        reader: baseReader,
        stage,
        role,
        lane,
        mandatory: true,
        status: 'incomplete',
        tree: null,
        reason: 'duplicate_reader_ledger',
        owner: anyBlocked ? 'owner' : 'lane',
        action: anyBlocked
          ? `escalate to owner: superseded reader ${baseReader} appears in another ledger (${dirs}) including a blocked review (do not edit, retry, or reroute)`
          : `remove duplicate ledger entries for ${baseReader} (${dirs}) and run a clean pass`,
      });
      return;
    }
    for (const s of baseSources) {
      if (s.episodes.some(ep => Boolean(ep.blocked || ep.brief?.status === 'BLOCKED'))) {
        emitBlockedOrStale(baseReader, s.episodes, basePlan);
      }
    }
  };
  for (const [baseReader, targetReader] of supersededCovered) checkCoveredBaseSources(baseReader, targetReader);
  for (const [baseReader, targetReader] of rerunCoveredBases) {
    if (!supersededCovered.has(baseReader)) checkCoveredBaseSources(baseReader, targetReader);
  }
  for (const mm of mismatchedManifests) {
    stages.push({
      reader: `pass-dir/${mm.dirName}`,
      stage: 'specialists',
      role: 'specialist-batched',
      lane: 'functional',
      mandatory: true,
      status: 'incomplete',
      tree: null,
      reason: 'manifest_ledger_mismatch',
      owner: 'lane',
      action: `pass-manifest.json in ${mm.dirName} points to a different ledger (${path.basename(path.dirname(mm.actual))}); regenerate the pass manifest cleanly`,
    });
  }

  const allReaders = new Set<string>([
    ...plannedByReader.keys(),
    ...[...sourcesByReader.keys()].filter(r => !supersededCovered.has(r) && !rerunCoveredBases.has(r)),
  ]);
  let carriedMeta: ReviewStagesReport['carried'] | undefined;
  let passCarriedFromTree: string | undefined;
  let passHasExact = false;
  for (const reader of allReaders) {
    const planned = plannedByReader.get(reader);
    const rerun = parseRerunReader(reader);
    const sourceKey = sourcesByReader.has(reader) ? reader : (rerun ? rerun.base : reader);
    const sources = sourcesByReader.get(sourceKey) ?? [];
    if (sources.length > 1) {
      let anyBlocked = false;
      for (const s of sources) {
        const res = emitBlockedOrStale(reader, s.episodes, planned);
        if (res.blocked) anyBlocked = true;
      }
      const firstEv = sources[0]!.episodes.at(-1)!;
      const role = planned?.role ?? (typeof firstEv.render.role === 'string' ? firstEv.render.role : roleOf(reader));
      const hasTargeted = Boolean(planned?.classes?.length || (Array.isArray(firstEv.render.classes) && firstEv.render.classes.length));
      const lane = laneOfReader(reader, role, hasTargeted);
      const stage = planned?.stage ?? (typeof firstEv.render.stage === 'string' ? firstEv.render.stage : stageOfRole(role));
      const dirs = [...new Set(sources.map(s => s.dirName))].sort().join(', ');
      stages.push({
        reader,
        stage,
        role,
        lane,
        mandatory: true,
        status: 'incomplete',
        tree: null,
        reason: 'duplicate_reader_ledger',
        owner: anyBlocked ? 'owner' : 'lane',
        action: anyBlocked
          ? `escalate to owner: reader ${reader} appears in multiple ledgers (${dirs}) including a blocked review (do not edit, retry, or reroute)`
          : `remove duplicate ledger entries for ${reader} (${dirs}) and run a clean pass`,
      });
      continue;
    }
    const onlySource = sources[0];
    const plannedManifests = plannedManifestsByReader.get(reader);
    const onlySourceRole = onlySource?.episodes.at(-1)?.render.role;
    const preliminaryRole = planned?.role ?? (typeof onlySourceRole === 'string' ? onlySourceRole : roleOf(reader));
    const sourceMatchesManifest = !plannedManifests || !onlySource
      || plannedManifests.every(pm =>
        pm.ledger === onlySource.source
        || (pm.pass !== null && onlySource.pass === pm.pass && onlySource.voicesDir && stageOfRole(preliminaryRole) === 'voices'),
      );
    const mismatchedManifestSource = !sourceMatchesManifest;
    if (mismatchedManifestSource && onlySource) {
      emitBlockedOrStale(reader, onlySource.episodes, planned);
    }
    const ev = mismatchedManifestSource ? undefined : resolveReaderEvidence(reader, planned, byReader, episodesByReader);
    const role = (planned?.role ?? (typeof ev?.render.role === 'string' ? ev.render.role : roleOf(reader)));
    const hasTargeted = Boolean(planned?.classes?.length || (Array.isArray(ev?.render.classes) && ev.render.classes.length));
    const lane = laneOfReader(reader, role, hasTargeted);
    const stage = planned?.stage ?? (typeof ev?.render.stage === 'string' ? ev.render.stage : stageOfRole(role));
    const briefProfile = planned?.brief_profile ?? (typeof ev?.render.brief_profile === 'string' ? ev.render.brief_profile : undefined);
    const renderTree = typeof ev?.render.tree === 'string' ? ev.render.tree : null;
    const renderedSha = typeof ev?.render.sha256 === 'string' ? ev.render.sha256 : undefined;

    if (!ev) {
      const base: StageState = { reader, stage, role, lane, mandatory: true, status: 'incomplete', tree: null, reason: 'not_rendered', ...(briefProfile ? { brief_profile: briefProfile } : {}) };
      stages.push({ ...base, ...guidanceFor(base, opts.currentTree) });
      continue;
    }
    if (!opts.workdirClean) {
      const base: StageState = { reader, stage, role, lane, mandatory: true, status: 'stale', tree: renderTree, reason: 'dirty_working_tree', ...(briefProfile ? { brief_profile: briefProfile } : {}), ...(renderedSha ? { rendered_sha256: renderedSha } : {}) };
      stages.push({ ...base, ...guidanceFor(base, opts.currentTree) });
      continue;
    }

    const isPassReader = anyPassDir ? ev.inPassDir : true;
    if (!opts.currentTree || !renderTree || renderTree !== opts.currentTree) {
      const carried = opts.carry && opts.currentTree && renderTree ? checkCarry(renderTree, role) : null;
      if (!carried?.ok) {
        const base: StageState = { reader, stage, role, lane, mandatory: true, status: 'stale', tree: renderTree, reason: renderTree ? 'tree_changed' : 'missing_tree_binding', ...(briefProfile ? { brief_profile: briefProfile } : {}), ...(renderedSha ? { rendered_sha256: renderedSha } : {}) };
        stages.push({ ...base, ...guidanceFor(base, opts.currentTree) });
        continue;
      }
      if (carried.mode !== 'exact' && renderTree) {
        if (!carriedMeta) carriedMeta = { from_tree: renderTree, mode: carried.mode };
        if (isPassReader && !passCarriedFromTree) passCarriedFromTree = renderTree;
      }
    } else if (isPassReader) {
      passHasExact = true;
    }

    const briefStatus = ev.brief?.status ?? 'NOT_SENT';
    const outStatus = ev.output?.status;
    if (onlySource?.voicesDir && stageOfRole(role) !== 'voices') {
      const isBlocked = Boolean(ev.blocked || briefStatus === 'BLOCKED');
      const reason = isBlocked ? (ev.blocked ? ev.blocked.kind : 'pre_dispatch_incompatible') : 'unexpected_reader_in_voices_dir';
      const base: StageState = {
        reader, stage, role, lane, mandatory: true, status: 'incomplete', tree: renderTree, reason,
        ...(briefProfile ? { brief_profile: briefProfile } : {}),
        ...(renderedSha ? { rendered_sha256: renderedSha } : {}),
      };
      stages.push(isBlocked
        ? { ...base, ...guidanceFor(base, opts.currentTree) }
        : { ...base, owner: 'lane', action: `run ${reader} in a primary pass directory instead of ${onlySource.dirName}` });
      continue;
    }
    if (briefStatus === 'MATCH' && outStatus === 'MATCH' && !ev.fetchViolation && !ev.sameFamily && !ev.blocked) {
      stages.push({
        reader, stage, role, lane, mandatory: true, status: 'bound', tree: renderTree,
        ...(briefProfile ? { brief_profile: briefProfile } : {}),
        ...(renderedSha ? { rendered_sha256: renderedSha } : {}),
      });
      continue;
    }

    const reason = ev.blocked ? ev.blocked.kind
      : ev.fetchViolation ? 'fetch_violation'
      : ev.sameFamily ? 'same_family_outside_voice'
      : briefStatus === 'BLOCKED' ? 'pre_dispatch_incompatible'
      : briefStatus === 'UNAVAILABLE' ? (/cyber_policy/i.test(ev.outsideReason ?? '') ? 'provider_refused' : 'unavailable')
      : briefStatus === 'CANCELLED' ? 'cancelled'
      : briefStatus === 'NOT_SENT' ? 'not_sent'
      : briefStatus === 'NOT_COLLECTED' ? 'not_collected'
      : briefStatus === 'QUARANTINED' ? 'quarantined'
      : briefStatus === 'MISMATCH' ? 'brief_mismatch'
      : outStatus && outStatus !== 'MATCH' ? outStatus.toLowerCase()
      : 'incomplete';
    const base: StageState = {
      reader, stage, role, lane, mandatory: true, status: 'incomplete', tree: renderTree, reason,
      ...(briefProfile ? { brief_profile: briefProfile } : {}),
      ...(renderedSha ? { rendered_sha256: renderedSha } : {}),
    };
    stages.push({ ...base, ...guidanceFor(base, opts.currentTree) });
  }

  for (const slot of duplicateSlots) {
    const names = [...slot.names].sort().join(', ');
    const hasBlocked = blockedSlotKeys.has(slot.key);
    stages.push({
      reader: `pass-dir/p${slot.pass}${slot.voices ? '-voices' : ''}`,
      stage: slot.voices ? 'voices' : 'specialists',
      role: slot.voices ? 'adversarial-native' : 'specialist-batched',
      lane: slot.voices ? 'voices' : 'functional',
      mandatory: true,
      status: 'incomplete',
      tree: null,
      reason: 'duplicate_pass_dir',
      owner: hasBlocked ? 'owner' : 'lane',
      action: hasBlocked
        ? `escalate to owner: duplicate pass ledgers (${names}) for pass ${slot.pass}${slot.voices ? ' voices' : ''} include a blocked review (do not edit, retry, or delete without owner approval)`
        : `remove duplicate pass ledgers (${names}) occupying pass ${slot.pass}${slot.voices ? ' voices' : ''} and run a clean pass`,
    });
  }

  for (const orphanFile of opts.orphanVoices ?? []) {
    const dirName = path.basename(path.dirname(path.resolve(orphanFile)));
    let hasBlocked = false;
    for (const [reader, episodes] of collectLedgerEvidence(orphanFile, true)) {
      const res = emitBlockedOrStale(reader, episodes);
      if (res.blocked) hasBlocked = true;
    }
    stages.push({
      reader: `pass-dir/${dirName}`,
      stage: 'voices',
      role: 'adversarial-native',
      lane: 'voices',
      mandatory: true,
      status: 'incomplete',
      tree: null,
      reason: 'orphan_voices_dir',
      owner: hasBlocked ? 'owner' : 'lane',
      action: hasBlocked
        ? `escalate to owner: orphan voices directory ${dirName} has no matching primary pass and includes a blocked review`
        : `voices directory ${dirName} has no matching primary pass; run the corresponding primary pass or remove the orphan directory`,
    });
  }

  const bound = stages.filter(s => s.status === 'bound');
  const incomplete = stages.filter(s => s.status === 'incomplete');
  const stale = stages.filter(s => s.status === 'stale');
  const judgeOk = !anyJudgeBad && (!anyOutput || !anyJudgeMissing);
  const reviewComplete = stages.length > 0 && opts.workdirClean && !!opts.currentTree && incomplete.length === 0 && stale.length === 0 && judgeOk;
  const unblock: string[] = [];
  for (const s of [...stale, ...incomplete]) {
    unblock.push(`${s.reader} (${s.lane}, ${s.status}: ${s.reason ?? 'incomplete'}) -> owner=${s.owner ?? 'lane'}: ${s.action ?? 'complete stage'}`);
  }
  if (stages.length > 0 && incomplete.length === 0 && stale.length === 0 && !judgeOk) {
    unblock.push(anyJudgeBad ? 'judgment rejected or mismatched -> owner=lane: fix judgment and rerun gstack-review-dispatch judge + verify' : 'collected findings unjudged -> owner=lane: run gstack-review-dispatch judge + verify');
  }

  return {
    tree: opts.currentTree,
    workdir_clean: opts.workdirClean,
    review_complete: reviewComplete,
    complete: reviewComplete,
    bound,
    incomplete,
    stale,
    stages,
    unblock,
    ...(reviewComplete && carriedMeta
      ? { carried: { ...carriedMeta, ...(!passHasExact && passCarriedFromTree ? { pass_from_tree: passCarriedFromTree } : {}) } }
      : {}),
  };
}

/** Evaluate decoupled exact-tree review stage state for one pass ledger (and optional manifest). */
export function evaluateReviewStages(opts: {
  ledger: string;
  manifest?: Manifest | null;
  workdir?: string;
  currentTree?: string | null;
  workdirClean?: boolean;
  carryCheck?: StageTreeCarryChecker;
  base?: string;
  head?: string | null;
  scoped?: readonly string[];
  targetedAtHead?: boolean;
}): ReviewStagesReport {
  const workdir = opts.workdir ?? process.cwd();
  const currentTree = opts.currentTree !== undefined ? opts.currentTree : checkoutTree(workdir);
  const workdirClean = opts.workdirClean !== undefined ? opts.workdirClean : isWorkdirClean(workdir);
  const manifest = opts.manifest ?? readSiblingManifest(opts.ledger);
  const carry = opts.carryCheck
    ? { workdir, base: opts.base ?? manifest?.base ?? resolveBaseBranch(workdir), head: opts.head, scoped: opts.scoped, ...(opts.targetedAtHead !== undefined ? { targetedAtHead: opts.targetedAtHead } : {}), checkCarry: opts.carryCheck }
    : undefined;
  return evaluateFromSources({
    ledgers: [opts.ledger],
    manifests: manifest ? [{ manifest, siblingLedger: canonicalPath(opts.ledger), manifestDir: canonicalPath(path.dirname(path.resolve(opts.ledger))) }] : [],
    currentTree,
    workdirClean,
    carry,
  });
}

/**
 * Evaluate decoupled exact-tree review stage state across a run's dispatch ledgers.
 * Returns null when none of the ledgers carry rendered-brief events (legacy collect-only synthetic ledgers).
 */
export function evaluateRunStages(opts: {
  ledgers: readonly string[];
  workdir?: string;
  currentTree?: string | null;
  workdirClean?: boolean;
  carryCheck?: StageTreeCarryChecker;
  base?: string;
  head?: string | null;
  scoped?: readonly string[];
}): ReviewStagesReport | null {
  const { active, orphanVoices } = latestPassGroup(opts.ledgers);
  if (!active.length) return null;
  const manifests: ManifestEntry[] = [];
  for (const lf of active) {
    const manifest = readSiblingManifest(lf);
    if (!manifest) continue;
    manifests.push({ manifest, siblingLedger: canonicalPath(lf), manifestDir: canonicalPath(path.dirname(path.resolve(lf))) });
  }
  const workdir = opts.workdir ?? process.cwd();
  const currentTree = opts.currentTree !== undefined ? opts.currentTree : checkoutTree(workdir);
  const workdirClean = opts.workdirClean !== undefined ? opts.workdirClean : isWorkdirClean(workdir);
  const carry = opts.carryCheck
    ? { workdir, base: opts.base ?? manifests.find(m => m.manifest.base)?.manifest.base ?? resolveBaseBranch(workdir), head: opts.head, scoped: opts.scoped, checkCarry: opts.carryCheck }
    : undefined;
  return evaluateFromSources({ ledgers: active, manifests, currentTree, workdirClean, carry, orphanVoices });
}

export function formatStageStatusLines(report: ReviewStagesReport): string[] {
  const lines: string[] = [
    `REVIEW_STAGES: complete=${report.review_complete ? 'yes' : 'no'} tree=${report.tree ?? 'none'} workdir_clean=${report.workdir_clean ? 'yes' : 'no'} bound=${report.bound.length} incomplete=${report.incomplete.length} stale=${report.stale.length}`,
  ];
  for (const s of report.bound) {
    lines.push(`STAGE_BOUND: reader=${s.reader} lane=${s.lane} tree=${s.tree ?? 'none'}${s.brief_profile ? ` brief=${s.brief_profile}` : ''}`);
  }
  for (const s of report.incomplete) {
    lines.push(`STAGE_INCOMPLETE: reader=${s.reader} lane=${s.lane} reason=${s.reason ?? 'incomplete'} tree=${s.tree ?? 'none'} owner=${s.owner ?? 'lane'} action=${JSON.stringify(s.action ?? '')}`);
  }
  for (const s of report.stale) {
    lines.push(`STAGE_STALE: reader=${s.reader} lane=${s.lane} recorded_tree=${s.tree ?? 'none'} current_tree=${report.tree ?? 'none'} reason=${s.reason ?? 'tree_changed'} owner=${s.owner ?? 'lane'} action=${JSON.stringify(s.action ?? '')}`);
  }
  if (!report.review_complete) {
    const unresolved = [...report.stale, ...report.incomplete].map(s => s.reader);
    lines.push(`REVIEW_UNBLOCK: tree=${report.tree ?? 'none'} unresolved=${unresolved.join(',') || 'judge'} next=${JSON.stringify(report.unblock[0] ?? 'complete review stages and verify')}`);
  }
  return lines;
}

export const STAGE_RESUME_MAX_ATTEMPTS = 1;

export type ResumePlanResult =
  | { ok: true; alreadyBound: true; reader: PassReader; tree: string; preserved: string[] }
  | { ok: true; alreadyBound: false; reader: PassReader; tree: string; preserved: string[]; attempt: number }
  | { ok: false; code: 'STAGE_RESUME_STALE_TREE' | 'STAGE_RESUME_CAP' | 'STAGE_RESUME_USE_RETRY' | 'STAGE_RESUME_BLOCKED'; message: string; report: ReviewStagesReport }
  | { ok: false; invalidReader: true; message: string; report: ReviewStagesReport };

/**
 * Validate single-stage resume on a pass manifest:
 *   - Fails closed with STAGE_RESUME_STALE_TREE if the working tree has uncommitted tracked edits
 *     or if HEAD^{tree} moved since any prior stage in the pass was rendered (zero stale credit).
 *   - Leaves every already-bound stage untouched and selects only the target incomplete reader.
 */
export function validateStageResume(opts: {
  manifest: Manifest;
  reader: string;
  workdir?: string;
  currentTree?: string | null;
  workdirClean?: boolean;
}): ResumePlanResult {
  const workdir = opts.workdir ?? process.cwd();
  const currentTree = opts.currentTree !== undefined ? opts.currentTree : checkoutTree(workdir);
  const workdirClean = opts.workdirClean !== undefined ? opts.workdirClean : isWorkdirClean(workdir);
  const report = evaluateReviewStages({ ledger: opts.manifest.ledger, manifest: opts.manifest, workdir, currentTree, workdirClean });

  if (!workdirClean) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: `working tree at ${workdir} has uncommitted tracked edits; single-stage resume requires an exact unchanged committed tree (zero stale credit); commit or revert edits and start a fresh pass`,
      report,
    };
  }
  if (!currentTree) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: `cannot read HEAD^{tree} at ${workdir}; single-stage resume requires an exact verifiable tree`,
      report,
    };
  }
  if (report.stale.length > 0) {
    const first = report.stale[0]!;
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: `tree changed since prior stages were bound (${first.reader} recorded ${first.tree?.slice(0, 12) ?? 'none'}, current HEAD^{tree} is ${currentTree.slice(0, 12)}); prior functional credit is invalidated (zero stale credit); start a fresh review pass`,
      report,
    };
  }

  const target = opts.manifest.readers.find(r => r.reader === opts.reader && !r.quarantined && !r.superseded_by);
  if (!target) {
    return {
      ok: false,
      invalidReader: true,
      message: `no active reader ${opts.reader} in pass ${opts.manifest.pass}`,
      report,
    };
  }
  const preserved = report.bound.map(s => s.reader);
  if (preserved.includes(target.reader)) {
    return { ok: true, alreadyBound: true, reader: target, tree: currentTree, preserved };
  }
  const stageRow = report.stages.find(s => s.reader === target.reader);
  const ledgerEvents = readLedger(opts.manifest.ledger);
  if (stageRow?.reason === 'pre_dispatch_incompatible' || stageRow?.reason === 'returned_refusal' || activeBlocked(ledgerEvents, target.reader)) {
    const kind = stageRow?.reason === 'returned_refusal' ? 'returned_refusal' : 'pre_dispatch_incompatible';
    return {
      ok: false,
      code: 'STAGE_RESUME_BLOCKED',
      message: `${target.reader} is blocked (${kind}); refusing resume/retry/reroute — escalate to owner for brief or scope repair`,
      report,
    };
  }
  if (target.role === 'outside-voice' && stageRow?.reason === 'provider_refused') {
    return {
      ok: false,
      code: 'STAGE_RESUME_USE_RETRY',
      message: `${target.reader} ended with cyber_policy_refused; refusing resume to the same model/brief (use gstack-review-dispatch retry --manifest <manifest> --reader ${target.reader} --error-file <file> for the bounded retry chain)`,
      report,
    };
  }
  const ledgerResumes = ledgerEvents
    .filter(e => e.event === 'stage-resumed' && e.reader === target.reader && e.tree === currentTree)
    .length;
  const attemptsUsed = Math.max(ledgerResumes, target.resume_attempts ?? 0);
  if (attemptsUsed >= STAGE_RESUME_MAX_ATTEMPTS) {
    return {
      ok: false,
      code: 'STAGE_RESUME_CAP',
      message: `${target.reader} already used ${attemptsUsed}/${STAGE_RESUME_MAX_ATTEMPTS} allowed single-stage resume attempt(s) on tree ${currentTree.slice(0, 12)}; refusing unbounded retry loop`,
      report,
    };
  }
  return { ok: true, alreadyBound: false, reader: target, tree: currentTree, preserved, attempt: attemptsUsed + 1 };
}


