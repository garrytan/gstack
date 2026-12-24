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
import { isRetiredRole } from './code-reviewers';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import { activeBlocked, readLedger, readerKey, roleOf, verify, type LedgerEvent, type ReviewBlockedRecord, type VerifyRow } from './review-ledger';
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

const realDir = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
/** The fingerprint a reply must report: "<HEAD^{tree}> <toplevel>". */
function checkoutTree(dir: string): string | null {
  const git = (a: string[]) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', timeout: 30_000 });
  const tree = git(['rev-parse', 'HEAD^{tree}']), top = git(['rev-parse', '--show-toplevel']);
  return tree.status === 0 && top.status === 0 ? `${tree.stdout.trim()} ${realDir(top.stdout.trim())}` : null;
}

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
  if (role === 'adversarial-native' || role === 'outside-voice') return 'voices';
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

const isRead = (ev: ReaderEvidence) => ev.brief?.status === 'MATCH' && ev.output?.status === 'MATCH' && !ev.fetchViolation && !ev.sameFamily && !ev.blocked;

function latestPassGroup(files: readonly string[]): string[] {
  const withRenders = files.filter(f => readLedger(f).some(e => e.event === 'rendered'));
  if (!withRenders.length) return [];
  const passNum = (f: string): number | null => {
    const dir = path.basename(path.dirname(path.resolve(f)));
    const m = /^p(\d+)(?:-voices)?$/.exec(dir);
    return m ? Number(m[1]) : null;
  };
  const nums = withRenders.map(passNum).filter((n): n is number => n !== null);
  if (!nums.length) return withRenders;
  const voices = (f: string) => path.dirname(path.resolve(f)).endsWith('-voices');
  const readers = new Set(withRenders.filter(f => !voices(f)).map(passNum).filter(n => n !== null));
  const maxPass = Math.max(...(readers.size ? nums.filter(n => readers.has(n)) : nums));
  const renders = (f: string) => readLedger(f).filter(e => e.event === 'rendered');
  const latest = withRenders.filter(f => passNum(f) === maxPass && !(readers.size && voices(f))).flatMap(renders);
  const trees = new Set(latest.map(e => e.tree)), start = Math.min(...latest.map(e => Date.parse(String(e.at))));
  const sameCode = (f: string) => renders(f).some(e => trees.has(e.tree));
  const startedLater = (f: string) => renders(f).some(e => !(Date.parse(String(e.at)) < start));
  const outsideVoices = (f: string) => [...collectLedgerEvidence(f, true)].filter(([reader]) => reader.startsWith('outside-voice')).map(([, episodes]) => episodes.at(-1)!);
  const ownVoice = withRenders.some(f => passNum(f) === maxPass && sameCode(f) && outsideVoices(f).length);
  const earlierTrees = new Set(withRenders.filter(f => !voices(f) && passNum(f) !== maxPass).flatMap(renders).map(e => e.tree));
  const unread = (f: string) => outsideVoices(f).filter(v => !isRead(v) || v.judgeBad || v.judgeMissing);
  const startedAt = (v: ReaderEvidence) => Date.parse(String(v.render.at));
  const replaced = (f: string) => withRenders.some(o => !unread(o).length && outsideVoices(o).some(v => unread(f).every(u => startedAt(v) > startedAt(u))));
  // An outside voice belongs to the latest review by the code it read, whatever number it was saved under. Under a number no other
  // reader has, it also belongs when it started later. One saved under the latest number whose answer wasn't read stays until a later one's was.
  return withRenders.filter(f => {
    const n = passNum(f);
    if (n === null) return true;
    if (n === maxPass) return !voices(f) || sameCode(f) || startedLater(f) || !renders(f).every(e => earlierTrees.has(e.tree)) || !replaced(f);
    if (readers.has(n)) return voices(f) && !ownVoice && sameCode(f);
    return sameCode(f) || startedLater(f);
  });
}

function readSiblingManifest(ledgerFile: string): Manifest | null {
  const mf = manifestPath(path.dirname(path.resolve(ledgerFile)));
  if (!fs.existsSync(mf)) return null;
  return readManifest(mf);
}

/** Readers whose superseded_by chain resolves to an active planned reader (fail closed on dangling or cyclic links). */
function supersededCoveredReaders(byReader: ReadonlyMap<string, PassReader>, plannedByReader: ReadonlyMap<string, PassReader>): Set<string> {
  const covered = new Set<string>();
  for (const [reader, r] of byReader) {
    if (!r.superseded_by) continue;
    const seen = new Set<string>([reader]);
    let cur: string | undefined = r.superseded_by;
    while (cur && !seen.has(cur)) {
      if (plannedByReader.has(cur)) { covered.add(reader); break; }
      seen.add(cur);
      cur = byReader.get(cur)?.superseded_by;
    }
  }
  return covered;
}

function evaluateFromSources(opts: {
  ledgers: readonly string[];
  manifests: readonly Manifest[];
  currentTree: string | null;
  workdirClean: boolean;
  carry?: StageTreeCarryContext;
}): ReviewStagesReport {
  const episodesByReader = new Map<string, ReaderEvidence[]>();
  let anyPassDir = false;
  let anyJudgeBad = false;
  let anyJudgeMissing = false;
  let anyOutput = false;
  for (const lf of opts.ledgers) {
    const isPassDir = /^p\d+(?:-voices)?$/.test(path.basename(path.dirname(path.resolve(lf))));
    if (isPassDir) anyPassDir = true;
    const map = collectLedgerEvidence(lf, isPassDir);
    for (const [reader, episodes] of map) {
      const ev = episodes.at(-1)!;
      const prev = episodesByReader.get(reader)?.at(-1);
      const prevMs = prev && typeof prev.render.at === 'string' ? Date.parse(prev.render.at) : NaN;
      const nextMs = typeof ev.render.at === 'string' ? Date.parse(ev.render.at) : NaN;
      const keepPrev = !!prev && Number.isFinite(prevMs) && Number.isFinite(nextMs) && prevMs > nextMs;
      if (!keepPrev) {
        episodesByReader.set(reader, episodes);
      }
      if (ev.judgeBad) anyJudgeBad = true;
      if (ev.judgeMissing) anyJudgeMissing = true;
      if (ev.output) anyOutput = true;
    }
  }

  const byReader = new Map<string, PassReader>();
  const plannedByReader = new Map<string, PassReader>();
  for (const m of opts.manifests) {
    for (const r of m.readers) {
      if (r.prompt_file) continue;
      byReader.set(r.reader, r);
      if (r.quarantined || r.superseded_by) continue;
      plannedByReader.set(r.reader, r);
    }
  }

  const supersededCovered = supersededCoveredReaders(byReader, plannedByReader);
  const rerunCoveredBases = new Set<string>();
  for (const pr of plannedByReader.keys()) {
    const rerun = parseRerunReader(pr);
    if (rerun && !byReader.has(rerun.base)) rerunCoveredBases.add(rerun.base);
  }
  const allReaders = new Set<string>([
    ...plannedByReader.keys(),
    ...[...episodesByReader.keys()].filter(r => !supersededCovered.has(r) && !rerunCoveredBases.has(r)),
  ]);
  const stages: StageState[] = [], answered = new Set<string>();
  const carryCache = new Map<string, StageTreeCarryResult>();
  let carriedMeta: ReviewStagesReport['carried'] | undefined;
  let passCarriedFromTree: string | undefined;
  let passHasExact = false;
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
  for (const reader of allReaders) {
    const planned = plannedByReader.get(reader);
    const ev = resolveReaderEvidence(reader, planned, byReader, episodesByReader);
    const role = (planned?.role ?? (typeof ev?.render.role === 'string' ? ev.render.role : roleOf(reader)));
    const hasTargeted = Boolean(planned?.classes?.length || (Array.isArray(ev?.render.classes) && ev.render.classes.length));
    const lane = laneOfReader(reader, role, hasTargeted);
    const stage = planned?.stage ?? (typeof ev?.render.stage === 'string' ? ev.render.stage : stageOfRole(role));
    const briefProfile = planned?.brief_profile ?? (typeof ev?.render.brief_profile === 'string' ? ev.render.brief_profile : undefined);
    const renderTree = typeof ev?.render.tree === 'string' ? ev.render.tree : null;
    const renderedSha = typeof ev?.render.sha256 === 'string' ? ev.render.sha256 : undefined;

    if (ev?.output?.status === 'MATCH') answered.add(reader);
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
    if (isRead(ev)) {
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

  // A review that started before code review became the red team and the outside voice finishes without the readers it no longer needs.
  const dropped = stages.filter(s => isRetiredRole(s.role) && s.status !== 'bound' && !answered.has(s.reader));
  if (dropped.length) {
    const kept = stages.filter(s => !dropped.includes(s));
    const plans = opts.manifests.map(m => (m.plan_lines ?? []).join('\n'));
    const laterPass = plans.some(p => /^REVIEW_PLAN: .*\bpass=(?:[2-9]|\d{2,})\b/m.test(p));
    const lightDocs = kept.length > 0 && plans.some(p => /^REVIEW_CLASS: docs\b/m.test(p)) && !plans.some(p => /^REVIEW_DEPTH: full\b/m.test(p));
    const needed = [...(lightDocs || (opts.manifests.length > 0 && opts.manifests.every(m => m.voices_only)) ? [] : ['red-team']), ...(lightDocs || laterPass ? [] : ['outside-voice'])];
    for (const role of needed) if (!kept.some(s => s.role === role)) {
      const base: StageState = { reader: role, stage: stageOfRole(role), role, lane: laneOfReader(role), mandatory: true, status: 'incomplete', tree: null, reason: 'not_planned' };
      kept.push({ ...base, owner: 'lane', action: `this review started before ${role} became required; start a new review pass (gstack-review-dispatch pass, planned as pass 1), which runs it` });
    }
    stages.splice(0, stages.length, ...kept);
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
    manifests: manifest ? [manifest] : [],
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
  const active = latestPassGroup(opts.ledgers);
  if (!active.length) return null;
  const manifests = active.map(readSiblingManifest).filter((m): m is Manifest => m !== null);
  const workdir = opts.workdir ?? process.cwd();
  const currentTree = opts.currentTree !== undefined ? opts.currentTree : checkoutTree(workdir);
  const workdirClean = opts.workdirClean !== undefined ? opts.workdirClean : isWorkdirClean(workdir);
  const carry = opts.carryCheck
    ? { workdir, base: opts.base ?? manifests.find(m => m.base)?.base ?? resolveBaseBranch(workdir), head: opts.head, scoped: opts.scoped, checkCarry: opts.carryCheck }
    : undefined;
  return evaluateFromSources({ ledgers: active, manifests, currentTree, workdirClean, carry });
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


