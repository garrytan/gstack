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
import { spawnSync } from './spawn-sync';
import { checkoutTree } from './review-brief';
import { readLedger, roleOf, verify, type LedgerEvent, type VerifyRow } from './review-ledger';
import { manifestPath, readManifest, type Manifest, type PassReader } from './review-pass';

export type StageLane = 'functional' | 'security' | 'voices';
export type StageStatus = 'bound' | 'incomplete' | 'stale';

export interface StageState {
  reader: string;
  stage: string;
  role: string;
  lane: StageLane;
  mandatory: boolean;
  status: StageStatus;
  tree: string | null;
  reason?: string;
  owner?: string;
  action?: string;
  brief_profile?: string;
  rendered_sha256?: string;
}

export interface ReviewStagesReport {
  tree: string | null;
  workdir_clean: boolean;
  review_complete: boolean;
  complete: boolean;
  bound: StageState[];
  incomplete: StageState[];
  stale: StageState[];
  stages: StageState[];
  unblock: string[];
}

export function isWorkdirClean(workdir: string): boolean {
  const r = spawnSync('git', ['diff', '--quiet', 'HEAD', '--'], { cwd: workdir, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0;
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
  const providerBlocked = stage.reason === 'unavailable' || stage.reason === 'provider_refused' || stage.reason === 'cancelled';
  if (providerBlocked && (stage.lane === 'security' || stage.lane === 'voices')) {
    return {
      owner: 'lane-or-captain',
      action: `resume mandatory stage ${stage.reader} on unchanged tree ${shortTree} via gstack-review-dispatch resume --manifest <manifest> --reader ${stage.reader}, or escalate to Captain if all eligible reviewers are blocked`,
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
  outsideReason?: string;
  fetchViolation: boolean;
  sameFamily: boolean;
  judgeBad: boolean;
  judgeMissing: boolean;
}

function collectLedgerEvidence(ledgerFile: string): Map<string, ReaderEvidence> {
  const events = readLedger(ledgerFile);
  if (!events.length) return new Map();
  const v = verify(ledgerFile);
  const fetchViolations = new Set(v.rows.filter(r => r.kind === 'FETCH' && r.status === 'VIOLATION').map(r => r.reader));
  const sameFamilyReaders = new Set(v.rows.filter(r => r.kind === 'OUTSIDE' && r.status === 'SAME_FAMILY').map(r => r.reader));
  const judgeRow = v.rows.find(r => r.kind === 'JUDGE');
  const judgeBad = !!judgeRow && (judgeRow.status === 'REJECTED' || judgeRow.status === 'MISMATCH');
  const judgeMissing = !!judgeRow && judgeRow.status === 'MISSING';

  const renders = events.flatMap((e, i) => (e.event === 'rendered' ? [i] : []));
  const byReader = new Map<string, ReaderEvidence>();
  for (let n = 0; n < renders.length; n++) {
    const at = renders[n]!;
    const render = events[at]!;
    const reader = String(render.reader);
    const next = renders.slice(n + 1).find(j => events[j]!.reader === reader) ?? events.length;
    const nth = renders.slice(0, n + 1).filter(j => events[j]!.reader === reader).length;
    const label = nth > 1 ? `${reader}@${nth}` : reader;
    const brief = v.rows.filter(r => r.kind === 'BRIEF' && r.reader === label).at(-1);
    const output = v.rows.filter(r => r.kind === 'OUTPUT' && r.reader === label).at(-1);
    const insideOutputs = events.slice(at + 1, next).filter(e => e.event === 'output' && e.reader === reader);
    const lastOut = insideOutputs.at(-1);
    const outsideReason = typeof lastOut?.outside_reason === 'string' ? lastOut.outside_reason : undefined;
    const passName = typeof render.pass === 'string' ? render.pass : undefined;
    const stageName = typeof render.stage === 'string' ? render.stage : undefined;
    const fetchViolation = !!passName && !!stageName && [...fetchViolations].some(k => k.startsWith(`${passName}/${stageName}#`));
    byReader.set(reader, {
      render,
      brief,
      output,
      outsideReason,
      fetchViolation,
      sameFamily: sameFamilyReaders.has(reader),
      judgeBad,
      judgeMissing,
    });
  }
  return byReader;
}

function latestPassGroup(files: readonly string[]): string[] {
  const withRenders = files.filter(f => readLedger(f).some(e => e.event === 'rendered'));
  if (!withRenders.length) return [];
  const passNum = (f: string): number | null => {
    const dir = path.basename(path.dirname(path.resolve(f)));
    const m = /^p(d+)(?:-voices)?$/.exec(dir);
    return m ? Number(m[1]) : null;
  };
  const nums = withRenders.map(passNum).filter((n): n is number => n !== null);
  if (!nums.length) return withRenders;
  const maxPass = Math.max(...nums);
  return withRenders.filter(f => {
    const n = passNum(f);
    return n === null || n === maxPass;
  });
}

function readSiblingManifest(ledgerFile: string): Manifest | null {
  const mf = manifestPath(path.dirname(path.resolve(ledgerFile)));
  if (!fs.existsSync(mf)) return null;
  try { return readManifest(mf); } catch { return null; }
}

function evaluateFromSources(opts: {
  ledgers: readonly string[];
  manifests: readonly Manifest[];
  currentTree: string | null;
  workdirClean: boolean;
}): ReviewStagesReport {
  const evidenceByReader = new Map<string, ReaderEvidence>();
  let anyJudgeBad = false;
  let anyJudgeMissing = false;
  let anyOutput = false;
  for (const lf of opts.ledgers) {
    const map = collectLedgerEvidence(lf);
    for (const [reader, ev] of map) {
      evidenceByReader.set(reader, ev);
      if (ev.judgeBad) anyJudgeBad = true;
      if (ev.judgeMissing) anyJudgeMissing = true;
      if (ev.output) anyOutput = true;
    }
  }

  const plannedByReader = new Map<string, PassReader>();
  for (const m of opts.manifests) {
    for (const r of m.readers) {
      if (r.prompt_file || r.quarantined || r.superseded_by) continue;
      plannedByReader.set(r.reader, r);
    }
  }

  const allReaders = new Set<string>([...plannedByReader.keys(), ...evidenceByReader.keys()]);
  const stages: StageState[] = [];
  for (const reader of allReaders) {
    const planned = plannedByReader.get(reader);
    const ev = evidenceByReader.get(reader);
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

    if (!opts.currentTree || !renderTree || renderTree !== opts.currentTree) {
      const base: StageState = { reader, stage, role, lane, mandatory: true, status: 'stale', tree: renderTree, reason: renderTree ? 'tree_changed' : 'missing_tree_binding', ...(briefProfile ? { brief_profile: briefProfile } : {}), ...(renderedSha ? { rendered_sha256: renderedSha } : {}) };
      stages.push({ ...base, ...guidanceFor(base, opts.currentTree) });
      continue;
    }

    const briefStatus = ev.brief?.status ?? 'NOT_SENT';
    const outStatus = ev.output?.status;
    if (briefStatus === 'MATCH' && outStatus === 'MATCH' && !ev.fetchViolation && !ev.sameFamily) {
      stages.push({
        reader, stage, role, lane, mandatory: true, status: 'bound', tree: renderTree,
        ...(briefProfile ? { brief_profile: briefProfile } : {}),
        ...(renderedSha ? { rendered_sha256: renderedSha } : {}),
      });
      continue;
    }

    const reason = ev.fetchViolation ? 'fetch_violation'
      : ev.sameFamily ? 'same_family_outside_voice'
      : briefStatus === 'UNAVAILABLE' ? (ev.outsideReason === 'cyber_policy_refused' ? 'provider_refused' : 'unavailable')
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
  };
}

/** Evaluate decoupled exact-tree review stage state for one pass ledger (and optional manifest). */
export function evaluateReviewStages(opts: {
  ledger: string;
  manifest?: Manifest | null;
  workdir?: string;
  currentTree?: string | null;
  workdirClean?: boolean;
}): ReviewStagesReport {
  const workdir = opts.workdir ?? process.cwd();
  const currentTree = opts.currentTree !== undefined ? opts.currentTree : checkoutTree(workdir);
  const workdirClean = opts.workdirClean !== undefined ? opts.workdirClean : isWorkdirClean(workdir);
  return evaluateFromSources({
    ledgers: [opts.ledger],
    manifests: opts.manifest ? [opts.manifest] : [],
    currentTree,
    workdirClean,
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
}): ReviewStagesReport | null {
  const active = latestPassGroup(opts.ledgers);
  if (!active.length) return null;
  const manifests = active.map(readSiblingManifest).filter((m): m is Manifest => m !== null);
  const workdir = opts.workdir ?? process.cwd();
  const currentTree = opts.currentTree !== undefined ? opts.currentTree : checkoutTree(workdir);
  const workdirClean = opts.workdirClean !== undefined ? opts.workdirClean : isWorkdirClean(workdir);
  return evaluateFromSources({ ledgers: active, manifests, currentTree, workdirClean });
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

export type ResumePlanResult =
  | { ok: true; alreadyBound: true; reader: PassReader; tree: string; preserved: string[] }
  | { ok: true; alreadyBound: false; reader: PassReader; tree: string; preserved: string[] }
  | { ok: false; code: 'STAGE_RESUME_STALE_TREE'; message: string; report: ReviewStagesReport }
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
  return { ok: true, alreadyBound: false, reader: target, tree: currentTree, preserved };
}

function treeSha(tree: string | null | undefined): string | null {
  if (typeof tree !== 'string') return null;
  const sha = tree.trim().split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

/** Validate a serialized review-stages object against a checkout's exact HEAD^{tree} and clean working tree. */
export function validateStagesForReceipt(opts: {
  stages: ReviewStagesReport;
  expectedTree: string | null;
  workdirClean: boolean;
}): { ok: true } | { ok: false; code: 'RECEIPT_REVIEW_INCOMPLETE' | 'STAGE_RESUME_STALE_TREE'; message: string } {
  if (!opts.workdirClean || !opts.stages.workdir_clean) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: 'working tree has uncommitted tracked edits; bound review stages carry zero stale credit',
    };
  }
  const expectedTree = opts.expectedTree;
  const expectedSha = treeSha(expectedTree);
  const actualSha = treeSha(opts.stages.tree);
  const fullMismatch = !!expectedTree && !!opts.stages.tree && expectedTree.includes(' ') && opts.stages.tree.includes(' ') && opts.stages.tree !== expectedTree;
  if (!expectedSha || !actualSha || actualSha !== expectedSha || fullMismatch) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: `review stages bound tree ${actualSha?.slice(0, 12) ?? 'none'} does not match receipt HEAD^{tree} ${expectedSha?.slice(0, 12) ?? 'none'}; zero stale credit across tree edits`,
    };
  }
  if (opts.stages.stale.length > 0) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: `stale review stage(s): ${opts.stages.stale.map(s => `${s.reader} (recorded=${s.tree?.slice(0, 12) ?? 'none'} current=${expectedSha.slice(0, 12)})`).join(', ')}`,
    };
  }
  if (!opts.stages.review_complete || opts.stages.incomplete.length > 0) {
    const detail = opts.stages.incomplete.length
      ? opts.stages.incomplete.map(s => `${s.reader} [${s.lane}: ${s.reason ?? 'incomplete'}, owner=${s.owner ?? 'lane'}]`).join('; ')
      : (opts.stages.unblock[0] ?? 'mandatory review stages are incomplete');
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_INCOMPLETE',
      message: `mandatory review stages are incomplete on tree ${expectedSha.slice(0, 12)}: ${detail}`,
    };
  }
  return { ok: true };
}
