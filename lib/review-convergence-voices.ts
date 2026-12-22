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
import { fromRecordedRefusal, isOpenFindingStop, isHardPermanentStopLock, isPermanentStopLock, isReversibleTwoRoundCapReason, isTransientOrReversibleStop, type Finding, type FindingSeverity, type PermanentStopLike, type RoundSnapshot } from "./review-convergence-types";
import { FUTURE_CLOCK_SKEW_MS, parseIsoUtcMsStrict } from "./review-convergence-approvals";
import type { LogScanOpts, ScannedReviewRound } from "./review-convergence-log";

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
  const isNative = v.source === "in-host" || v.source === "claude";
  const isOutside = !isNative && (v.skill === "codex-review" || Boolean(v.source) || Boolean(v.outsideProvider) || Boolean(v.outsideStatus));
  if (isOutside) return "outside-voice";
  if (v.skill === "adversarial-review" || v.skill === "edge-case-audit") return "adversarial-native";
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
  unchangedOpen: number;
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
  let unchangedOpen = 0;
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
      unchangedOpen: 0,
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
    if (wasOpenInPrev) unchangedOpen += 1;
    else newSubstantive += 1;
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
    unchangedOpen,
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
  // Round counts are telemetry-only; never restrict legacy cap reconciliation by pass count.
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
  if (!isPermanentStopLock(fromRecordedRefusal(stop, localStops))) return false;
  return !isLegacyReasonlessCapStopReconciled(stop, localStops, localRecords);
}

export function isReceiptStopPermanentWithLedger(
  r: LocalStopMatchLike,
  localStops?: readonly LocalStopMatchLike[],
  localRecords?: readonly { head?: string; tree?: string; run?: string }[],
): boolean {
  return r.mark === "stop" && !mirrorsLocalOpenFindingStop(r, localStops) && isStopPermanentWithLedger({ ...r, source: "stop" }, localStops, localRecords);
}

/** A PR-body marker of an open-finding stop this branch's ledger also holds: the ledger's copy, which names the findings, decides. */
export const mirrorsLocalOpenFindingStop = (r: LocalStopMatchLike, localStops: readonly LocalStopMatchLike[] = []): boolean =>
  isOpenFindingStop(r) && Boolean(r.head) && localStops.some((s) => isOpenFindingStop(s) && s.head?.toLowerCase() === r.head!.toLowerCase());

export const isHardReceiptStop = (r: LocalStopMatchLike & { mark?: string }, localStops?: readonly LocalStopMatchLike[]): boolean =>
  r.mark === "stop" && !mirrorsLocalOpenFindingStop(r, localStops) && isHardPermanentStopLock(fromRecordedRefusal({ ...r, source: "stop" }, localStops));

/** Marks the round a read-only pass and a fix pass on one commit share as the read-only one. */
export function markTrailingReadOnlyOverlaps(shipRounds: ScannedReviewRound[], opts?: LogScanOpts): void {
  if (!opts?.readOnlyKeys || !opts?.fixKeys) return;
  const byKey = new Map<string, number[]>();
  for (let i = 0; i < shipRounds.length; i += 1) {
    const k = `${shipRounds[i]!.head}:${shipRounds[i]!.tree}`;
    if (opts.readOnlyKeys.has(k) && opts.fixKeys.has(k)) { const a = byKey.get(k) ?? []; a.push(i); byKey.set(k, a); }
  }
  for (const [k, idxs] of byKey.entries()) {
    if (idxs.length < 2 || idxs.some((i) => shipRounds[i]!.readOnly)) continue;
    const win = opts.roWindowByKey?.get(k);
    let pick: ScannedReviewRound | null = null;
    if (win) {
      const cands = idxs.map((idx) => shipRounds[idx]!).filter((c) => c.bindingState !== "changed").map((c) => ({ c, ts: parseIsoUtcMsStrict(c.timestamp) }));
      const post = cands.filter((x) => x.ts !== null && x.ts >= win.startMs);
      if (post.length > 0) {
        pick = win.completedMs !== undefined ? post.reduce((b, x) => (Math.abs(x.ts! - win.completedMs!) <= Math.abs(b.ts! - win.completedMs!) ? x : b)).c : post[post.length - 1]!.c;
      } else {
        const skew = cands.filter((x) => x.ts !== null && x.ts >= win.startMs - FUTURE_CLOCK_SKEW_MS);
        if (skew.length > 0) pick = skew[skew.length - 1]!.c;
      }
    } else {
      const last = shipRounds[idxs[idxs.length - 1]!]!;
      if (last.bindingState !== "changed") pick = last;
    }
    if (pick) pick.readOnly = true;
  }
}
