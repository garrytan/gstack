/**
 * review-convergence-voices — canonical voice-class normalization and
 * matched-voice trend comparison when later rounds expand the review panel.
 *
 * When a later round introduces a first-time voice class that did NOT run in
 * any prior round (e.g., Step 11 adversarial-native / outside-voice / targeted
 * added in R2 after a Step-9-only R1), brand-new non-critical, non-regression
 * findings exclusively from that first-time voice class are excluded from the
 * prev -> cur trend comparison (closures_gt_new_substantive / falling_severity)
 * while remaining open blockers so can_ship stays false until resolved and
 * participating fully in R2 -> R3 and all subsequent rounds.
 */
import * as fs from "node:fs";
import { spawnSync } from "./spawn-sync";
import { gateKey, readGateDispositions, type GateDisposition } from "./gate-dispositions";
import { isOpenFinding } from "./headless-artifacts";
import { isAuthoritativeForChannel } from "./lab-provenance";
import { readRuledNotes, shiftedFinding, type RuledNote } from "./ruled-notes";
import { isAttemptScopedStopReason, isHardPermanentStopLock, isPermanentStopLock, isPreservedMachineLocalStopReason, isReversibleTwoRoundCapReason, isTransientOrReversibleStop, type DecisionPointInput, type Finding, type FindingSeverity, type PermanentStopLike, type RoundSnapshot, type ShadowBranchLedger, type ShadowBranchStop, type ShadowBranchSummary } from "./review-convergence-types";

export type CanonicalVoiceClass = "step9" | "adversarial-native" | "outside-voice" | "targeted" | "fix-check";

export function normalizeVoiceClass(raw: unknown): CanonicalVoiceClass {
  if (typeof raw !== "string") return "step9";
  const k = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (!k) return "step9";
  if (k === "adversarial-native" || k === "adversarial" || k === "adversarial-review" || k === "edge-case-audit" || k === "adversarial-in-host" || k === "adversarial-claude") {
    return "adversarial-native";
  }
  if (k === "outside-voice" || k === "codex" || k === "codex-review" || k === "outside" || k === "claude-outside" || k === "cross-family") {
    return "outside-voice";
  }
  if (k === "targeted" || k === "targeted-review") return "targeted";
  if (k === "fix-check" || k === "review-fix-check") return "fix-check";
  return "step9";
}

export function voiceClassFromLogRow(v: {
  skill: string;
  source?: string | null;
  outsideProvider?: string | null;
  outsideStatus?: string | null;
}): CanonicalVoiceClass {
  const skill = typeof v.skill === "string" ? v.skill.trim() : "";
  if (skill === "review" || skill === "review-fix-check") return "step9";
  const src = typeof v.source === "string" ? v.source.trim().toLowerCase() : "";
  const outSt = typeof v.outsideStatus === "string" ? v.outsideStatus.trim().toLowerCase() : "";
  const outProv = typeof v.outsideProvider === "string" ? v.outsideProvider.trim() : "";
  const isNative = src === "in-host" || src === "claude";
  const outDisabled = outSt === "disabled" || outSt === "skipped";
  const isOutside = !isNative && (skill === "codex-review" || Boolean(src) || (!outDisabled && (Boolean(outProv) || Boolean(outSt))));
  if (isOutside) return "outside-voice";
  if (skill === "adversarial-review" || skill === "edge-case-audit") return "adversarial-native";
  return "step9";
}

export function inferRawFindingVoiceClass(raw: Record<string, unknown>, fallback: CanonicalVoiceClass = "step9"): CanonicalVoiceClass {
  if (typeof raw._voice_class === "string" && raw._voice_class.trim()) {
    return normalizeVoiceClass(raw._voice_class);
  }
  for (const field of [raw.voice_class, raw.raised_by, raw.voice, raw.specialist]) {
    if (typeof field !== "string" || !field.trim()) continue;
    const norm = normalizeVoiceClass(field);
    if (norm !== "step9") return norm;
  }
  return fallback;
}

export function collectPriorVoiceClasses(rounds: readonly RoundSnapshot[]): Set<CanonicalVoiceClass> | null {
  if (rounds.length < 2) return null;
  const prior = new Set<CanonicalVoiceClass>(["step9"]);
  for (let i = 0; i < rounds.length - 1; i += 1) {
    const r = rounds[i]!;
    if (!Array.isArray(r.review_roles_completed) || r.review_roles_completed.length === 0) return null;
    for (const role of r.review_roles_completed) prior.add(normalizeVoiceClass(role));
    for (const f of r.findings ?? []) {
      if (f) prior.add(inferRawFindingVoiceClass(f as unknown as Record<string, unknown>));
    }
  }
  return prior;
}

export function isFirstTimeVoiceFinding(f: Finding, priorVoices: Set<CanonicalVoiceClass> | null): boolean {
  if (!priorVoices) return false;
  const vc = inferRawFindingVoiceClass(f as unknown as Record<string, unknown>);
  return vc !== "step9" && !priorVoices.has(vc);
}

export interface TrendRootCause {
  root_cause_id: string;
  is_open: boolean;
  verified_closed: boolean;
  reopened: boolean;
  max_severity: FindingSeverity;
  max_rank: number;
  is_regression: boolean;
  aliases: Set<string>;
  allOpenFromFirstTimeVoice?: boolean;
}

export interface TrendRoundDedup {
  byRootCause: Map<string, TrendRootCause>;
  byAlias: Map<string, TrendRootCause>;
  openCount: number;
  openHigh: number;
  maxSeverityRank: number;
  weightedSeverity: number;
  unresolvedCritical: number;
}

export interface MatchedTrendResult {
  unaccountedPriorBlocker: boolean;
  verifiedClosures: number;
  newSubstantive: number;
  trendNewSubstantive: number;
  trendOpenCount: number;
  trendMaxSeverityRank: number;
  trendWeightedSeverity: number;
  recurringClosed: number;
  reopenedSerious: number;
  severityEscalated: boolean;
}

export function computeMatchedVoiceTrend(
  prevDedup: TrendRoundDedup | null,
  curDedup: TrendRoundDedup,
  previouslyClosed: Set<string>,
  isV2: boolean,
): MatchedTrendResult {
  let unaccountedPriorBlocker = false;
  let verifiedClosures = 0;
  let newSubstantive = 0;
  let trendNewSubstantive = 0;
  let trendOpenCount = 0;
  let trendOpenHigh = 0;
  let trendMaxSeverityRank = 0;
  let trendWeightedSeverity = 0;
  let recurringClosed = 0;
  let reopenedSerious = 0;
  let severityEscalated = false;

  if (!prevDedup) {
    for (const curRc of curDedup.byRootCause.values()) {
      if (curRc.is_open && (curRc.reopened || [...curRc.aliases].some((a) => previouslyClosed.has(a)))) {
        recurringClosed += 1;
        if (isV2 && curRc.max_rank >= 3 && !curRc.is_regression) reopenedSerious += 1;
      }
    }
    return {
      unaccountedPriorBlocker,
      verifiedClosures,
      newSubstantive: curDedup.openCount,
      trendNewSubstantive: curDedup.openCount,
      trendOpenCount: curDedup.openCount,
      trendMaxSeverityRank: curDedup.maxSeverityRank,
      trendWeightedSeverity: curDedup.weightedSeverity,
      recurringClosed,
      reopenedSerious,
      severityEscalated,
    };
  }

  const matchBuckets = (rcId: string, aliases: Set<string>, target: TrendRoundDedup): TrendRootCause[] => {
    const hits = new Set<TrendRootCause>();
    const direct = target.byRootCause.get(rcId);
    if (direct) hits.add(direct);
    for (const a of aliases) {
      const byA = target.byAlias.get(a);
      if (byA) hits.add(byA);
    }
    return [...hits];
  };

  for (const [rcId, prevRc] of prevDedup.byRootCause.entries()) {
    if (!prevRc.is_open) continue;
    const curBuckets = matchBuckets(rcId, prevRc.aliases, curDedup);
    if (curBuckets.length === 0) unaccountedPriorBlocker = true;
    else if (curBuckets.every((b) => b.verified_closed && !b.is_open)) verifiedClosures += 1;
    else if (curBuckets.some((b) => b.is_open && b.max_rank > prevRc.max_rank)) severityEscalated = true;
  }

  const matchedNewOpen: TrendRootCause[] = [];
  for (const [rcId, curRc] of curDedup.byRootCause.entries()) {
    if (!curRc.is_open) continue;
    const prevBuckets = matchBuckets(rcId, curRc.aliases, prevDedup);
    const wasOpenInPrev = prevBuckets.some((b) => b.is_open);
    const isRecurring = curRc.reopened || [...curRc.aliases].some((a) => previouslyClosed.has(a));
    if (isRecurring) {
      recurringClosed += 1;
      if (isV2 && curRc.max_rank >= 3 && !curRc.is_regression) reopenedSerious += 1;
    }
    if (!wasOpenInPrev) newSubstantive += 1;
    const isFirstTimeNew = !wasOpenInPrev && !isRecurring && !curRc.is_regression && curRc.max_severity !== "critical" && curRc.allOpenFromFirstTimeVoice === true;
    if (isFirstTimeNew) continue;
    trendOpenCount += 1;
    if (curRc.max_severity === "high") trendOpenHigh += 1;
    if (curRc.max_rank > trendMaxSeverityRank) trendMaxSeverityRank = curRc.max_rank;
    trendWeightedSeverity += curRc.max_rank;
    if (!wasOpenInPrev) {
      trendNewSubstantive += 1;
      matchedNewOpen.push(curRc);
    }
  }

  if (trendOpenHigh + curDedup.unresolvedCritical > prevDedup.openHigh + prevDedup.unresolvedCritical) severityEscalated = true;
  if (prevDedup.unresolvedCritical > 0 ? curDedup.unresolvedCritical >= prevDedup.unresolvedCritical : curDedup.unresolvedCritical > 0) severityEscalated = true;
  for (const curRc of matchedNewOpen) {
    if (curRc.max_rank > prevDedup.maxSeverityRank || curRc.max_severity === "critical" || trendWeightedSeverity >= prevDedup.weightedSeverity) {
      severityEscalated = true;
    }
  }

  return {
    unaccountedPriorBlocker,
    verifiedClosures,
    newSubstantive,
    trendNewSubstantive,
    trendOpenCount,
    trendMaxSeverityRank,
    trendWeightedSeverity,
    recurringClosed,
    reopenedSerious,
    severityEscalated,
  };
}

export function pinStep9FindingsVoiceClass(findings: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return findings.map((f) => ({ ...f, _voice_class: "step9" }));
}

export function promoteCorroboratedStep9VoiceFindings(
  targetFindings: Array<Record<string, unknown>>,
  voiceFindings: ReadonlyArray<Record<string, unknown>>,
  vc: CanonicalVoiceClass,
  keyOf: (f: Record<string, unknown>) => string,
): void {
  if (vc === "step9" || voiceFindings.length === 0 || targetFindings.length === 0) return;
  const voiceKeys = new Set<string>();
  for (const vf of voiceFindings) {
    const k = keyOf(vf);
    if (k && k !== "?::") voiceKeys.add(k.toLowerCase());
    if (typeof vf.root_cause_id === "string" && vf.root_cause_id.trim()) voiceKeys.add(vf.root_cause_id.trim().toLowerCase());
    if (typeof vf.fingerprint === "string" && vf.fingerprint.trim()) voiceKeys.add(vf.fingerprint.trim().toLowerCase());
    if (typeof vf.defect_fingerprint === "string" && vf.defect_fingerprint.trim()) voiceKeys.add(`fp:${vf.defect_fingerprint.trim().toLowerCase()}`);
  }
  if (voiceKeys.size === 0) return;
  for (const tf of targetFindings) {
    if (tf._voice_class !== "step9") continue;
    if (typeof tf.raised_by !== "string" || normalizeVoiceClass(tf.raised_by) !== vc) continue;
    const tk = keyOf(tf).toLowerCase();
    const rc = typeof tf.root_cause_id === "string" ? tf.root_cause_id.trim().toLowerCase() : "";
    const fp = typeof tf.fingerprint === "string" ? tf.fingerprint.trim().toLowerCase() : "";
    const dfp = typeof tf.defect_fingerprint === "string" && tf.defect_fingerprint.trim() ? `fp:${tf.defect_fingerprint.trim().toLowerCase()}` : "";
    if ((tk && voiceKeys.has(tk)) || (rc && voiceKeys.has(rc)) || (fp && voiceKeys.has(fp)) || (dfp && voiceKeys.has(dfp))) {
      tf._voice_class = vc;
    }
  }
}

export interface LocalStopMatchLike extends PermanentStopLike {
  head?: string;
  tree?: string;
  run?: string;
}

export function isLegacyReasonlessCapStopReconciled(
  entry: LocalStopMatchLike,
  localStops?: readonly LocalStopMatchLike[],
  _localRecords?: readonly { head?: string; tree?: string; run?: string }[],
): boolean {
  if (!localStops || localStops.length === 0) return false;
  if (entry.explicit_human_stop === true) return false;
  const raw = typeof entry.reason === "string" ? entry.reason.trim() : "";
  if (raw.length > 0 && !/^PR_ROUND_CAP$/i.test(raw)) return false;
  const passes = entry.review_loop?.passes ?? entry.review_loop?.rounds ?? entry.rounds ?? 0;
  if (passes > 2) return false;
  if (localStops.some((s) => isHardPermanentStopLock(s))) return false;
  const isGenuineReversibleCap = (s: LocalStopMatchLike): boolean => {
    if (s.source !== "cap-refusal" && s.reversible_opt_out !== true) return false;
    if (s.transient_refusal === true) return false;
    if (s.reversible_opt_out === true) return true;
    return isReversibleTwoRoundCapReason(s.reason);
  };
  const reversibleCaps = localStops.filter(isGenuineReversibleCap);
  if (reversibleCaps.length === 0) return false;
  const eHead = typeof entry.head === "string" ? entry.head.toLowerCase() : "";
  const eTree = typeof entry.tree === "string" ? entry.tree.toLowerCase() : "";
  const eRun = typeof entry.run === "string" ? entry.run : "";
  const matches = (x: { head?: string; tree?: string; run?: string }): boolean => {
    const xHead = typeof x.head === "string" ? x.head.toLowerCase() : "";
    const xTree = typeof x.tree === "string" ? x.tree.toLowerCase() : "";
    if (eHead && xHead) return eHead === xHead && (!eTree || !xTree || eTree === xTree);
    if (eTree && xTree) return eTree === xTree;
    return Boolean(eRun && typeof x.run === "string" && x.run === eRun);
  };
  return reversibleCaps.some(matches);
}

export function isStopPermanentWithLedger(
  stop: LocalStopMatchLike,
  localStops?: readonly LocalStopMatchLike[],
  localRecords?: readonly { head?: string; tree?: string; run?: string }[],
): boolean {
  if (!isPermanentStopLock(stop)) return false;
  return !isLegacyReasonlessCapStopReconciled(stop, localStops, localRecords);
}

export function isReceiptStopPermanentWithLedger(
  r: LocalStopMatchLike,
  localStops?: readonly LocalStopMatchLike[],
  localRecords?: readonly { head?: string; tree?: string; run?: string }[],
): boolean {
  return r.mark === "stop" && isStopPermanentWithLedger({ ...r, source: "stop" }, localStops, localRecords);
}

const SHA40_RE = /^[0-9a-f]{40}$/i;

export interface UnclearedAncestorBlockerEntry {
  blocker: string;
  stopHead: string;
  stopTree: string;
  stopAtMs: number;
  isStrictAncestor: boolean;
  isPreservedLocal: boolean;
  isTransient?: boolean;
  reason: string;
}

function isGitAncestorStrict(cwd: string, ancestorSha: string, descendantSha: string, env: NodeJS.ProcessEnv): { ok: true; isAncestor: boolean } | { ok: false } {
  const a = ancestorSha.trim().toLowerCase();
  const d = descendantSha.trim().toLowerCase();
  if (!SHA40_RE.test(a) || !SHA40_RE.test(d)) return { ok: true, isAncestor: false };
  if (a === d) return { ok: true, isAncestor: true };
  const r = spawnSync("git", ["-C", cwd, "merge-base", "--is-ancestor", a, d], {
    encoding: "utf8",
    timeout: 5_000,
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.status === 0) return { ok: true, isAncestor: true };
  if (r.status === 1) return { ok: true, isAncestor: false };
  return { ok: false };
}

export function isStrictAncestorStopClearedBy(
  stop: { head: string; tree: string; atMs: number },
  cand: { head: string; tree?: string; atMs: number },
  targetHead: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  targetTree = "",
): { ok: true; cleared: boolean } | { ok: false; reason: string } {
  if (!Number.isFinite(stop.atMs) || !Number.isFinite(cand.atMs) || cand.atMs <= stop.atMs) {
    return { ok: true, cleared: false };
  }
  const sTree = stop.tree.trim().toLowerCase();
  const cTree = typeof cand.tree === "string" ? cand.tree.trim().toLowerCase() : "";
  const tTree = typeof targetTree === "string" ? targetTree.trim().toLowerCase() : "";
  if (!sTree || !cTree || cTree === sTree) return { ok: true, cleared: false };
  if (tTree && tTree === sTree) return { ok: true, cleared: false };
  const sHead = stop.head.trim().toLowerCase();
  const cHead = cand.head.trim().toLowerCase();
  const tHead = targetHead.trim().toLowerCase();
  if (!SHA40_RE.test(sHead) || !SHA40_RE.test(cHead) || cHead === sHead) {
    return { ok: true, cleared: false };
  }
  const a1 = isGitAncestorStrict(cwd, sHead, cHead, env);
  if (!a1.ok) return { ok: false, reason: `ancestor_blocker_lineage_unverifiable (${cHead.slice(0, 12)})` };
  if (!a1.isAncestor) return { ok: true, cleared: false };
  if (cHead === tHead) return { ok: true, cleared: true };
  if (!SHA40_RE.test(tHead)) return { ok: true, cleared: false };
  const a2 = isGitAncestorStrict(cwd, cHead, tHead, env);
  if (!a2.ok) return { ok: false, reason: `ancestor_blocker_lineage_unverifiable (${cHead.slice(0, 12)})` };
  return { ok: true, cleared: a2.isAncestor };
}

const VOICE_SKILL_IDS = new Set(["adversarial-review", "codex-review", "edge-case-audit", "outside-voice"]);

function makeFallbackReviewLogVoiceBlockerAt(
  cwd: string,
  env: NodeJS.ProcessEnv,
  reviewLogPath: string | undefined,
): (hl: string, tl: string) => boolean {
  if (typeof reviewLogPath !== "string" || !reviewLogPath || !fs.existsSync(reviewLogPath)) return () => false;
  const rows: Record<string, any>[] = [];
  try {
    for (const line of fs.readFileSync(reviewLogPath, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rows.push(parsed as Record<string, any>);
      } catch { /* ignore malformed row in fallback scan */ }
    }
  } catch { /* unreadable review_log handled by caller */ }
  if (rows.length === 0) return () => false;
  return (hl: string, tl: string): boolean => {
    for (const row of rows) {
      if (!isAuthoritativeForChannel(row, env) || row.read_only === true) continue;
      const skill = typeof row.skill === "string" ? row.skill.trim() : "";
      if (skill === "review" || skill === "review-fix-check") continue;
      const isVoice = VOICE_SKILL_IDS.has(skill)
        || voiceClassFromLogRow({
          skill,
          source: typeof row.source === "string" ? row.source : null,
          outsideProvider: typeof row.outside_provider === "string" ? row.outside_provider : null,
          outsideStatus: typeof row.outside_status === "string" ? row.outside_status : null,
        }) !== "step9";
      if (!isVoice) continue;
      let rowHead = typeof row.commit_full === "string" ? row.commit_full.trim().toLowerCase() : "";
      if (!rowHead && typeof row.commit === "string" && row.commit.trim()) {
        const resolved = spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", `${row.commit.trim()}^{commit}`], { encoding: "utf8", env, timeout: 10_000 });
        if (resolved.status === 0 && resolved.stdout) rowHead = resolved.stdout.trim().toLowerCase();
      }
      const rowTree = typeof row.tree === "string" ? row.tree.trim().toLowerCase() : "";
      const rowWtree = typeof row.wtree === "string" ? row.wtree.trim().toLowerCase() : "";
      const headMatch = rowHead ? rowHead === hl : Boolean(tl && (rowTree === tl || rowWtree === tl));
      if (!headMatch) continue;
      if (tl && rowTree && rowTree !== tl) continue;
      if (row.status === "issues_found" || row.status === "issues_open" || row.status === "stopped") return true;
      if (Array.isArray(row.findings) && row.findings.some((f: unknown) => f && typeof f === "object" && isOpenFinding(f as Record<string, unknown>))) return true;
    }
    return false;
  };
}

export function isSameHeadStopCleared(
  stop: { at: string; head: string; tree: string; reason: string; source?: string; explicit_human_stop?: true; reversible_opt_out?: true; transient_refusal?: true; review_loop?: unknown; unresolved_blockers?: readonly string[] },
  rounds: readonly Record<string, any>[],
  target: { head: string; tree: string },
  env: NodeJS.ProcessEnv,
  hasBlockerAt: (head: string, tree: string) => boolean,
  opts: { allowTransientIssuesFound?: boolean; allowInterruptedActiveRound?: boolean; allowReadOnly?: (r: Record<string, any>) => boolean } = {},
): boolean {
  const stopMs = Date.parse(stop.at);
  if (!Number.isFinite(stopMs)) return false;
  const head = target.head.toLowerCase();
  const tree = target.tree.toLowerCase();
  const isCitationRound = (r: Record<string, any>) => {
    if (typeof r.out !== "string" || !r.out) return false;
    try {
      const mf = JSON.parse(fs.readFileSync(`${r.out}/pass-manifest.json`, "utf8"));
      return Boolean(mf && typeof mf === "object" && mf.citation);
    } catch { return false; }
  };
  const isStandaloneVoice = (r: Record<string, any>) => !isCitationRound(r) && Boolean(
    r.voices_only
    || (r.source === "review-log" && ((typeof r.log_skill === "string" && VOICE_SKILL_IDS.has(r.log_skill)) || (typeof r.pass_id === "string" && VOICE_SKILL_IDS.has(r.pass_id)))),
  );
  const atTargetChrono = rounds
    .map((r, idx) => ({ r, idx, ms: Date.parse(String(r.completed_at ?? r.started_at ?? "")) }))
    .filter(({ r }) =>
      isAuthoritativeForChannel(r, env)
      && (!r.read_only || Boolean(opts.allowReadOnly?.(r)))
      && typeof r.head === "string" && r.head.toLowerCase() === head
      && (!tree || (typeof r.tree === "string" && r.tree.toLowerCase() === tree))
      && (r.status === "clean" || r.status === "issues_found" || r.status === "stopped"),
    )
    .sort((a, b) => (Number.isFinite(a.ms) && Number.isFinite(b.ms) && a.ms !== b.ms ? a.ms - b.ms : a.idx - b.idx));
  const fullSubstantive = atTargetChrono.filter(({ r }) =>
    (r.source !== "stop" || (r.status === "clean" && Array.isArray(r.evidence_paths) && r.evidence_paths.length > 0)) && r.round_kind !== "scoped" && !isStandaloneVoice(r) && (r.status === "clean" || r.status === "issues_found"),
  );
  const latest = fullSubstantive.at(-1);
  if (!latest || !Number.isFinite(latest.ms) || latest.ms < stopMs) return false;
  const hasLaterStopped = atTargetChrono.some(({ r, ms, idx }) =>
    r.status === "stopped"
    && (!Number.isFinite(ms) || ms > latest.ms || (ms === latest.ms && idx > latest.idx)),
  );
  if (hasLaterStopped) return false;
  const latestR = latest.r;
  const latestBlocking = Array.isArray(latestR.blocking_open) ? latestR.blocking_open.filter((b: unknown) => typeof b === "string" && b && b !== "?::") : [];
  const latestClean = latestR.status === "clean" && latestBlocking.length === 0 && !latestR.unlocated_blocking && !hasBlockerAt(head, tree);
  if (latestClean) return true;
  if (opts.allowTransientIssuesFound !== false && latestR.status === "issues_found") {
    const noPriorCompletedAtTarget = !fullSubstantive.some(({ ms }) => Number.isFinite(ms) && ms <= stopMs);
    const isInterruptedActiveRound = opts.allowInterruptedActiveRound === true
      && stop.source === "cap-refusal"
      && latestR.convergence_mode === true
      && noPriorCompletedAtTarget
      && /working tree changed during active convergence round/i.test(stop.reason);
    if (isInterruptedActiveRound && latestBlocking.length > 0) return true;
    if (isTransientOrReversibleStop(stop) || isAttemptScopedStopReason(stop.reason)) {
      const stopBlockers = Array.isArray(stop.unresolved_blockers)
        ? stop.unresolved_blockers.map((b) => (typeof b === "string" ? b.trim().toLowerCase() : "")).filter((b) => b && b !== "?::")
        : [];
      const latestSet = new Set(latestBlocking.map((b: string) => b.trim().toLowerCase()));
      if (stopBlockers.length > 0 && stopBlockers.every((b) => latestSet.has(b))) return true;
    }
  }
  return false;
}

export function collectUnclearedAncestorStopBlockers(
  cwd: string,
  env: NodeJS.ProcessEnv,
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  isSupersededStop?: (s: ShadowBranchStop) => boolean,
  hasExternalBlockerAt?: (head: string, tree: string) => boolean,
): { ok: true; entries: UnclearedAncestorBlockerEntry[] } | { ok: false; reason: string } {
  const seenStops = new Set<string>();
  const stops: ShadowBranchStop[] = [];
  for (const s of [...ledger.stops, ...summary.stops]) {
    if (!isAuthoritativeForChannel(s, env)) continue;
    const hasRealStopBlockers = (s.unresolved_blockers ?? []).some((b) => typeof b === "string" && b.trim() && b.trim() !== "?::");
    if (s.source === "cap-refusal" && !hasRealStopBlockers && isSupersededStop?.(s)) continue;
    const key = `${s.at}|${s.head}|${s.tree}|${s.source}|${s.reason}|${(s.unresolved_blockers ?? []).join(",")}`;
    if (seenStops.has(key)) continue;
    seenStops.add(key);
    stops.push(s);
  }
  const isCitationRound = (r: Record<string, any>) => {
    if (typeof r.out !== "string" || !r.out) return false;
    try {
      const mf = JSON.parse(fs.readFileSync(`${r.out}/pass-manifest.json`, "utf8"));
      return Boolean(mf && typeof mf === "object" && mf.citation);
    } catch { return false; }
  };
  const isStandaloneVoice = (r: Record<string, any>) => !isCitationRound(r) && Boolean(
    r.voices_only
    || (r.source === "review-log" && ((typeof r.log_skill === "string" && VOICE_SKILL_IDS.has(r.log_skill)) || (typeof r.pass_id === "string" && VOICE_SKILL_IDS.has(r.pass_id)))),
  );
  const summaryIds = new Set<string>(
    summary.records.map((r) => (typeof (r as Record<string, any>).id === "string" ? (r as Record<string, any>).id : "")).filter(Boolean),
  );
  const mergedRounds = [
    ...summary.records,
    ...ledger.rounds.filter((r) => !(typeof (r as Record<string, any>).id === "string" && summaryIds.has((r as Record<string, any>).id))),
  ];
  const externalVoiceBlockerAt = hasExternalBlockerAt ?? makeFallbackReviewLogVoiceBlockerAt(cwd, env, summary.review_log);
  const blockerAtCache = new Map<string, boolean>();
  const hasBlockerAt = (h: string, t: string): boolean => {
    const hl = h.toLowerCase();
    const tl = t.toLowerCase();
    const key = `${hl}:${tl}`;
    const cached = blockerAtCache.get(key);
    if (cached !== undefined) return cached;
    const hit = mergedRounds.some((m) => {
      if (!isAuthoritativeForChannel(m, env)) return false;
      const mRec = m as Record<string, any>;
      if (mRec.source === "stop") return false;
      if (m.head.toLowerCase() !== hl || (tl && m.tree.toLowerCase() !== tl)) return false;
      return Boolean(mRec.unlocated_blocking) || (Array.isArray(m.blocking_open) && m.blocking_open.length > 0);
    }) || externalVoiceBlockerAt(hl, tl);
    blockerAtCache.set(key, hit);
    return hit;
  };
  const authCompleted = mergedRounds.filter((r) => {
    if (!isAuthoritativeForChannel(r, env) || r.read_only) return false;
    const rec = r as Record<string, any>;
    if ((rec.source === "stop" && !(r.status === "clean" && Array.isArray(rec.evidence_paths) && rec.evidence_paths.length > 0)) || rec.round_kind === "scoped" || isStandaloneVoice(rec)) return false;
    return r.status === "clean" || r.status === "issues_found";
  });
  const head = summary.revision.head.toLowerCase();
  const tree = summary.revision.tree.toLowerCase();
  const entries: UnclearedAncestorBlockerEntry[] = [];
  for (const s of stops) {
    const real = (s.unresolved_blockers ?? []).map((b) => (typeof b === "string" ? b.trim() : "")).filter((b) => b && b !== "?::");
    if (real.length === 0) continue;
    const sHead = s.head.toLowerCase();
    const sTree = s.tree.toLowerCase();
    const sameHead = sHead === head;
    let isStrictAncestor = false;
    if (!sameHead && SHA40_RE.test(sHead)) {
      const anc = isGitAncestorStrict(cwd, sHead, head, env);
      if (!anc.ok) return { ok: false, reason: `ancestor_blocker_lineage_unverifiable (${sHead.slice(0, 12)})` };
      isStrictAncestor = anc.isAncestor;
    }
    const sameTreeOtherHead = !sameHead && !isStrictAncestor && Boolean(tree) && sTree === tree;
    if (!sameHead && !isStrictAncestor && !sameTreeOtherHead) continue;
    const stopMs = Date.parse(s.at);
    let cleared = false;
    if (Number.isFinite(stopMs)) {
      if (sameHead) {
        cleared = isSameHeadStopCleared(s, mergedRounds as unknown as Record<string, any>[], { head, tree }, env, hasBlockerAt, { allowTransientIssuesFound: true });
      } else if (isStrictAncestor) {
        for (const r of authCompleted) {
          const rMs = Date.parse(r.completed_at ?? r.started_at);
          if (!Number.isFinite(rMs) || rMs < stopMs) continue;
          const isClean = r.status === "clean" && Array.isArray(r.blocking_open) && r.blocking_open.length === 0 && !r.unlocated_blocking && !hasBlockerAt(r.head, r.tree);
          if (!isClean) continue;
          const chk = isStrictAncestorStopClearedBy({ head: sHead, tree: sTree, atMs: stopMs }, { head: r.head, tree: r.tree, atMs: rMs }, head, cwd, env, tree);
          if (!chk.ok) return chk;
          if (chk.cleared) { cleared = true; break; }
        }
      }
    }
    if (cleared) continue;
    const isPreservedLocal = isPreservedMachineLocalStopReason(s.reason);
    let ruledCache: readonly RuledNote[] | null = null;
    let gatedCache: readonly GateDisposition[] | null = null;
    const isApprovedClosed = (blocker: string): { ok: true; closed: boolean } | { ok: false; reason: string } => {
      ruledCache ??= readRuledNotes(cwd, env, summary.branch);
      gatedCache ??= readGateDispositions(cwd, env, summary.branch);
      const fpMatch = /^(.+):[1-9]\d*:([^:\s]+)$/.exec(blocker);
      for (const n of ruledCache) {
        const exactMatch = n.finding === blocker;
        const prefixMatch = Boolean(fpMatch && n.finding.startsWith(`${fpMatch[1]}:`) && n.finding.endsWith(`:${fpMatch[2]}`));
        if (!exactMatch && !prefixMatch) continue;
        const anc = isGitAncestorStrict(cwd, n.head, head, env);
        if (!anc.ok) return { ok: false, reason: `ancestor_blocker_lineage_unverifiable (${n.head.slice(0, 12)})` };
        if (!anc.isAncestor) continue;
        if (exactMatch) return { ok: true, closed: true };
        if (prefixMatch && shiftedFinding(cwd, n.finding, n.head, head) === blocker) {
          return { ok: true, closed: true };
        }
      }
      for (const d of gatedCache) {
        if (d.finding !== blocker && gateKey(d.finding, d.gate_id) !== blocker) continue;
        const anc = isGitAncestorStrict(cwd, d.head, head, env);
        if (!anc.ok) return { ok: false, reason: `ancestor_blocker_lineage_unverifiable (${d.head.slice(0, 12)})` };
        if (anc.isAncestor) return { ok: true, closed: true };
      }
      return { ok: true, closed: false };
    };
    const isTransient = s.transient_refusal === true || isTransientOrReversibleStop(s) || ((s as { explicit_human_stop?: boolean }).explicit_human_stop !== true && isAttemptScopedStopReason(s.reason));
    for (const blocker of real) {
      const closed = isApprovedClosed(blocker);
      if (!closed.ok) return closed;
      if (closed.closed) continue;
      entries.push({ blocker, stopHead: sHead, stopTree: sTree, stopAtMs: stopMs, isStrictAncestor, isPreservedLocal, isTransient, reason: s.reason });
    }
  }
  return { ok: true, entries };
}

function findingIdentifiers(f: DecisionPointInput["rounds"][number]["findings"][number]): Set<string> {
  const ids = new Set<string>();
  const add = (v?: string | null) => {
    if (typeof v !== "string") return;
    const t = v.trim().toLowerCase();
    if (!t) return;
    ids.add(t);
    if (t.startsWith("fp:")) ids.add(t.slice(3));
  };
  add(f.root_cause_id);
  add(f.finding_id);
  add(f.raw_finding_id);
  add(f.defect_fingerprint);
  add(f.replaces_root_cause_id);
  add(f.parent_root_cause_id);
  add(f.split_from);
  add(f.renamed_from);
  const rec = f as unknown as Record<string, unknown>;
  const fp = typeof rec.path === "string" ? rec.path.trim() : "";
  const fl = rec.line;
  if (fp && (typeof fl === "number" || (typeof fl === "string" && /^\d+$/.test(fl.trim())))) {
    const lineStr = String(fl).trim();
    const cat = typeof rec.category === "string" ? rec.category.trim() : "";
    add(`${fp}:${lineStr}:`);
    if (cat) add(`${fp}:${lineStr}:${cat}`);
  }
  return ids;
}

export function findUnaccountedAncestorBlockers(
  summary: ShadowBranchSummary,
  entries: readonly UnclearedAncestorBlockerEntry[],
  rounds: readonly DecisionPointInput["rounds"][number][],
  gitOpts?: { cwd?: string; env?: NodeJS.ProcessEnv },
): string[] {
  const latest = rounds.at(-1);
  const openIds = new Set<string>();
  for (const f of latest?.findings ?? []) {
    if (f.status !== "open" && f.status !== "reopened" && f.status !== "new_regression") continue;
    for (const id of findingIdentifiers(f)) openIds.add(id);
  }
  const isOpenAccounted = (b: string): boolean => openIds.has(b.trim().toLowerCase());
  const targetHead = typeof summary.revision?.head === "string" ? summary.revision.head.trim().toLowerCase() : "";
  const targetTree = typeof summary.revision?.tree === "string" ? summary.revision.tree.trim().toLowerCase() : "";
  const isVerifiedClosedFor = (norm: string, stopHead?: string, stopTree?: string, stopAtMs?: number, isStrictAncestor?: boolean, isTransient?: boolean): boolean => {
    const sTree = typeof stopTree === "string" && stopTree.trim() ? stopTree.trim().toLowerCase() : "";
    const sHead = typeof stopHead === "string" && stopHead.trim() ? stopHead.trim().toLowerCase() : "";
    for (let i = rounds.length - 1; i >= 0; i -= 1) {
      const r = rounds[i]!;
      const rMs = Date.parse(r.evaluated_at_utc);
      const closedHere = r.findings.some((f) => f.classification === "substantive_blocker" && f.status === "verified_closed" && findingIdentifiers(f).has(norm));
      if (!closedHere) continue;
      const reopenedLater = rounds.slice(i + 1).some((later) =>
        later.findings.some((f) => f.classification === "substantive_blocker" && f.status !== "verified_closed" && findingIdentifiers(f).has(norm)),
      );
      if (reopenedLater) continue;
      if (!sHead && !sTree && stopAtMs === undefined) return true;
      const rTree = typeof r.evaluated_tree_sha === "string" ? r.evaluated_tree_sha.trim().toLowerCase() : "";
      const rHead = typeof r.evaluated_head_sha === "string" ? r.evaluated_head_sha.trim().toLowerCase() : "";
      if (sTree && targetTree && targetTree === sTree) continue;
      const closedAtTransientStopCommit = Boolean(
        isStrictAncestor && isTransient && sHead && rHead === sHead && sTree && rTree === sTree
        && targetHead && targetHead !== sHead && targetTree && targetTree !== sTree,
      );
      if (closedAtTransientStopCommit) return true;
      if (!(isStrictAncestor && isTransient) && (!Number.isFinite(stopAtMs) || !Number.isFinite(rMs) || rMs <= stopAtMs!)) continue;
      if (isStrictAncestor ? (!sTree || !rTree || rTree === sTree) : (sTree && (!rTree || rTree === sTree))) continue;
      if (sHead) {
        if (!rHead) continue;
        if (isStrictAncestor) {
          if (rHead === sHead) continue;
          if (gitOpts?.cwd) {
            const anc1 = isGitAncestorStrict(gitOpts.cwd, sHead, rHead, gitOpts.env ?? process.env);
            if (!anc1.ok || !anc1.isAncestor) continue;
            if (targetHead && rHead !== targetHead) {
              const anc2 = isGitAncestorStrict(gitOpts.cwd, rHead, targetHead, gitOpts.env ?? process.env);
              if (!anc2.ok || !anc2.isAncestor) continue;
            }
          }
        }
      }
      return true;
    }
    return false;
  };
  const isSameHeadReversibleCap = (e: UnclearedAncestorBlockerEntry) =>
    !e.isStrictAncestor && Boolean(targetHead) && e.stopHead === targetHead
    && (isReversibleTwoRoundCapReason(e.reason) || /^PR_ROUND_CAP$/i.test(e.reason.trim()));
  const entryByNorm = new Map<string, UnclearedAncestorBlockerEntry[]>();
  for (const e of entries) {
    const k = e.blocker.toLowerCase();
    const list = entryByNorm.get(k) ?? [];
    list.push(e);
    entryByNorm.set(k, list);
  }
  const unaccounted = new Set<string>();
  for (const b of summary.unresolved_blockers) {
    const trimmed = typeof b === "string" ? b.trim() : "";
    if (!trimmed || trimmed === "?::" || isOpenAccounted(trimmed)) continue;
    const norm = trimmed.toLowerCase();
    const matchingStops = entryByNorm.get(norm);
    if (matchingStops?.length && matchingStops.every(isSameHeadReversibleCap)) continue;
    const closedAll = matchingStops?.length
      ? matchingStops.every((e) => isSameHeadReversibleCap(e) || isVerifiedClosedFor(norm, e.stopHead, e.stopTree, e.stopAtMs, e.isStrictAncestor, e.isTransient))
      : isVerifiedClosedFor(norm);
    if (!closedAll) unaccounted.add(trimmed);
  }
  for (const e of entries) {
    if (isSameHeadReversibleCap(e) || isOpenAccounted(e.blocker)) continue;
    if (!isVerifiedClosedFor(e.blocker.toLowerCase(), e.stopHead, e.stopTree, e.stopAtMs, e.isStrictAncestor, e.isTransient)) unaccounted.add(e.blocker);
  }
  return [...unaccounted].sort();
}
