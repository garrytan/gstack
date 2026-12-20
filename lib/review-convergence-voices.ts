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
import { spawnSync } from "./spawn-sync";
import { isAuthoritativeForChannel } from "./lab-provenance";
import { readRuledNotes, shiftedFinding } from "./ruled-notes";
import { gateKey, readGateDispositions } from "./gate-dispositions";
import { isAttemptScopedStopReason, isHardPermanentStopLock, isPermanentStopLock, isPreservedMachineLocalStopReason, isReversibleTwoRoundCapReason, isTransientOrReversibleStop, type Finding, type FindingSeverity, type PermanentStopLike, type RoundSnapshot } from "./review-convergence-types";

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

const SHA_HEX_RE = /^[0-9a-f]{40,64}$/i;
const gitAnc = (cwd: string, env: NodeJS.ProcessEnv, anc: string, desc: string): "yes" | "no" | "unknown" => {
  if (!SHA_HEX_RE.test(anc) || !SHA_HEX_RE.test(desc)) return "unknown";
  if (anc.toLowerCase() === desc.toLowerCase()) return "yes";
  const r = spawnSync("git", ["-C", cwd, "merge-base", "--is-ancestor", anc, desc], { encoding: "utf8", env, timeout: 10_000 });
  if (r.status === 0) return "yes";
  if (r.status === 1) return "no";
  if (r.status === 128) {
    const shallow = spawnSync("git", ["-C", cwd, "rev-parse", "--is-shallow-repository"], { encoding: "utf8", env, timeout: 10_000 });
    if (shallow.status === 0 && shallow.stdout.trim() === "false") {
      const descRes = spawnSync("git", ["-C", cwd, "cat-file", "-e", `${desc}^{commit}`], { encoding: "utf8", env, timeout: 10_000 });
      if (descRes.status === 0) {
        const ancRes = spawnSync("git", ["-C", cwd, "cat-file", "-e", `${anc}^{commit}`], { encoding: "utf8", env, timeout: 10_000 });
        if (!ancRes.error && ancRes.status !== null && ancRes.status !== 0) return "no";
      }
    }
  }
  return "unknown";
};
const STANDALONE_VOICE_SKILLS = new Set(["adversarial-review", "codex-review", "edge-case-audit", "outside-voice"]);
const isSubstantiveCleanRow = (r: Record<string, any>): boolean => {
  if (r.source === "stop" || r.read_only || r.round_kind === "scoped" || r.voices_only) return false;
  if (r.source === "review-log") {
    const skill = typeof r.log_skill === "string" ? r.log_skill.trim().toLowerCase() : "";
    const passId = typeof r.pass_id === "string" ? r.pass_id.trim().toLowerCase() : "";
    if (STANDALONE_VOICE_SKILLS.has(skill) || STANDALONE_VOICE_SKILLS.has(passId)) return false;
  }
  return r.status === "clean" && !(Array.isArray(r.blocking_open) && r.blocking_open.length > 0) && !r.unlocated_blocking;
};

export interface UnclearedAncestorBlockerEntry {
  blocker: string;
  stopHead: string;
  stopTree: string;
  stopAtMs: number;
  isStrictAncestor: boolean;
  isPreservedLocal: boolean;
  reason: string;
  explicitHumanStop?: boolean;
  reversibleOptOut?: boolean;
  transientRefusal?: boolean;
}

export function isStrictAncestorStopClearedBy(
  stop: { head: string; tree: string; atMs: number },
  cand: { head: string; tree: string; atMs: number },
  targetHead: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  targetTree?: string,
): { ok: true; cleared: boolean } | { ok: false; reason: string } {
  const sHead = stop.head.toLowerCase(), cHead = cand.head.toLowerCase(), tHead = targetHead.toLowerCase();
  const sTree = stop.tree.toLowerCase(), cTree = cand.tree.toLowerCase(), tTree = (targetTree ?? "").toLowerCase();
  if (!Number.isFinite(stop.atMs) || !Number.isFinite(cand.atMs) || cand.atMs <= stop.atMs) return { ok: true, cleared: false };
  if (!cTree || !sTree || cTree === sTree) return { ok: true, cleared: false };
  if (tTree && tTree === sTree) return { ok: true, cleared: false };
  if (cHead === sHead) return { ok: true, cleared: false };
  const sToC = gitAnc(cwd, env, sHead, cHead);
  if (sToC === "unknown") return { ok: false, reason: `cannot verify ancestor lineage from ${sHead.slice(0, 12)} to ${cHead.slice(0, 12)}` };
  if (sToC === "no") return { ok: true, cleared: false };
  const cToT = gitAnc(cwd, env, cHead, tHead);
  if (cToT === "unknown") return { ok: false, reason: `cannot verify ancestor lineage from ${cHead.slice(0, 12)} to ${tHead.slice(0, 12)}` };
  return { ok: true, cleared: cToT === "yes" };
}

export function collectUnclearedAncestorStopBlockers(
  cwd: string,
  env: NodeJS.ProcessEnv,
  summary: { branch: string; revision: { head: string; tree: string }; records: ReadonlyArray<Record<string, any>>; stops: ReadonlyArray<Record<string, any>> },
  ledger: { stops?: ReadonlyArray<Record<string, any>>; rounds?: ReadonlyArray<Record<string, any>> },
  isSupersededStop?: (s: any) => boolean,
  hasSameHeadVoiceBlocker?: (head: string, tree: string) => boolean,
): { ok: true; entries: UnclearedAncestorBlockerEntry[] } | { ok: false; reason: string } {
  const curHead = summary.revision.head.toLowerCase(), curTree = summary.revision.tree.toLowerCase();
  const allStops = [...(summary.stops ?? []), ...(ledger.stops ?? [])]
    .filter(s => isAuthoritativeForChannel(s as any, env) && !(isSupersededStop?.(s)));
  if (allStops.length === 0) return { ok: true, entries: [] };
  const cleanRounds = [...(summary.records ?? []), ...(ledger.rounds ?? [])]
    .filter(r => isAuthoritativeForChannel(r as any, env) && isSubstantiveCleanRow(r));
  let ruledCache: ReturnType<typeof readRuledNotes> | undefined;
  let gatedCache: ReturnType<typeof readGateDispositions> | undefined;
  const isDisposed = (b: string, sHead: string): boolean => {
    ruledCache ??= readRuledNotes(cwd, env, summary.branch);
    gatedCache ??= readGateDispositions(cwd, env, summary.branch);
    const m = /^(.+):[1-9]\d*:([^:\s]+)$/.exec(b);
    return ruledCache.some(n => {
      if (gitAnc(cwd, env, n.head, curHead) !== "yes") return false;
      const nHead = n.head.toLowerCase();
      if (nHead === sHead && n.finding === b) return true;
      if (!m || !n.finding.startsWith(`${m[1]}:`) || !n.finding.endsWith(`:${m[2]}`)) return n.finding === b;
      if (gitAnc(cwd, env, nHead, sHead) === "yes") return shiftedFinding(cwd, n.finding, nHead, sHead) === b;
      if (gitAnc(cwd, env, sHead, nHead) === "yes") return shiftedFinding(cwd, b, sHead, nHead) === n.finding;
      return false;
    }) || gatedCache.some(d => (d.finding === b || gateKey(d.finding, d.gate_id) === b) && gitAnc(cwd, env, d.head, curHead) === "yes");
  };
  const seen = new Map<string, UnclearedAncestorBlockerEntry>();
  for (const s of allStops) {
    const rawBlockers: string[] = Array.isArray(s.unresolved_blockers) ? s.unresolved_blockers.filter((b: unknown): b is string => typeof b === "string" && b.length > 0 && b !== "?::") : [];
    if (!rawBlockers.length) continue;
    const sHead = typeof s.head === "string" ? s.head.toLowerCase() : "";
    const sTree = typeof s.tree === "string" ? s.tree.toLowerCase() : "";
    const stopAtMs = Date.parse(String(s.at ?? ""));
    const anc = sHead === curHead ? "yes" : gitAnc(cwd, env, sHead, curHead);
    if (anc === "unknown") return { ok: false, reason: `cannot verify ancestor stop lineage for ${sHead.slice(0, 12) || "missing"}` };
    const isSameTreeAmend = anc === "no" && Boolean(curTree && sTree && sTree === curTree);
    if (anc === "no" && !isSameTreeAmend) continue;
    const isStrictAncestor = anc === "yes" && sHead !== curHead;
    let cleared = false;
    for (const r of cleanRounds) {
      const rHead = typeof r.head === "string" ? r.head.toLowerCase() : "";
      const rTree = typeof r.tree === "string" ? r.tree.toLowerCase() : "";
      const rMs = Date.parse(String(r.completed_at ?? r.started_at ?? ""));
      if (hasSameHeadVoiceBlocker?.(rHead, rTree)) continue;
      if (!isStrictAncestor) {
        if (rHead === curHead && (!curTree || rTree === curTree) && Number.isFinite(stopAtMs) && Number.isFinite(rMs) && rMs > stopAtMs) { cleared = true; break; }
      } else {
        const chk = isStrictAncestorStopClearedBy({ head: sHead, tree: sTree, atMs: stopAtMs }, { head: rHead, tree: rTree, atMs: rMs }, curHead, cwd, env, curTree);
        if (!chk.ok) continue;
        if (chk.cleared) { cleared = true; break; }
      }
    }
    if (cleared) continue;
    const stopReason = String(s.reason ?? "stop");
    const explicitHumanStop = s.explicit_human_stop === true;
    const reversibleOptOut = s.reversible_opt_out === true;
    const transientRefusal = s.transient_refusal === true;
    const nextPreserved = isPreservedMachineLocalStopReason(stopReason);
    const stopLike = (r: string, eh?: boolean, ro?: boolean, tr?: boolean) => ({ reason: r, ...(eh ? { explicit_human_stop: true as const } : {}), ...(ro ? { reversible_opt_out: true as const } : {}), ...(tr ? { transient_refusal: true as const } : {}) });
    const nextTransient = !explicitHumanStop && (isTransientOrReversibleStop(stopLike(stopReason, explicitHumanStop, reversibleOptOut, transientRefusal)) || isAttemptScopedStopReason(stopReason));
    for (const b of rawBlockers) {
      if (isDisposed(b, sHead)) continue;
      const key = `${b}@${sHead}`;
      const prev = seen.get(key);
      if (!prev) {
        seen.set(key, { blocker: b, stopHead: sHead, stopTree: sTree, stopAtMs, isStrictAncestor, isPreservedLocal: nextPreserved, reason: stopReason, explicitHumanStop, reversibleOptOut, transientRefusal });
      } else {
        const prevTransient = !prev.explicitHumanStop && (isTransientOrReversibleStop(stopLike(prev.reason, prev.explicitHumanStop, prev.reversibleOptOut, prev.transientRefusal)) || isAttemptScopedStopReason(prev.reason));
        const keepNextReason = (prevTransient && !nextTransient) || (!prev.isPreservedLocal && nextPreserved) || (!prev.explicitHumanStop && explicitHumanStop);
        seen.set(key, {
          ...prev,
          stopTree: prev.stopTree || sTree,
          stopAtMs: Number.isFinite(prev.stopAtMs) && Number.isFinite(stopAtMs) ? Math.max(prev.stopAtMs, stopAtMs) : (Number.isFinite(stopAtMs) ? stopAtMs : prev.stopAtMs),
          isPreservedLocal: prev.isPreservedLocal || nextPreserved,
          explicitHumanStop: Boolean(prev.explicitHumanStop || explicitHumanStop),
          reversibleOptOut: Boolean(prev.reversibleOptOut && reversibleOptOut),
          transientRefusal: Boolean(prev.transientRefusal && transientRefusal),
          reason: keepNextReason ? stopReason : prev.reason,
        });
      }
    }
  }
  return { ok: true, entries: [...seen.values()] };
}

export function findUnaccountedAncestorBlockers(
  summary: { revision?: { head?: string; tree?: string }; unresolved_blockers?: readonly string[]; records?: ReadonlyArray<Record<string, any>> },
  entries: readonly UnclearedAncestorBlockerEntry[],
  rounds: readonly RoundSnapshot[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; allowSameHeadRevCap?: boolean },
): string[] {
  const cwd = opts?.cwd ?? process.cwd();
  const env = opts?.env ?? process.env;
  const targetHead = (summary.revision?.head ?? "").toLowerCase();
  const targetTree = (summary.revision?.tree ?? "").toLowerCase();
  const findingIds = (f: Finding): Set<string> => {
    const ids = new Set<string>();
    const add = (v: unknown) => {
      if (typeof v !== "string") return;
      const t = v.trim().toLowerCase();
      if (!t) return;
      ids.add(t);
      if (t.startsWith("fp:")) ids.add(t.slice(3));
    };
    const r = f as unknown as Record<string, unknown>;
    for (const k of ["root_cause_id", "finding_id", "raw_finding_id", "defect_fingerprint", "renamed_from", "replaces_root_cause_id", "parent_root_cause_id", "split_from"]) add(r[k]);
    return ids;
  };
  const latestRound = rounds.at(-1);
  const latestOpenIds = new Set<string>();
  for (const f of latestRound?.findings ?? []) {
    if (f?.classification !== "substantive_blocker") continue;
    if (f.status !== "open" && f.status !== "reopened" && f.status !== "new_regression") continue;
    for (const id of findingIds(f)) latestOpenIds.add(id);
  }
  const matchesId = (f: Finding, bLow: string): boolean => findingIds(f).has(bLow);
  const unaccounted: string[] = [];
  const entryIds = new Set<string>();
  for (const e of entries) {
    const bLow = e.blocker.toLowerCase();
    entryIds.add(bLow);
    const isSameHeadRevCap = opts?.allowSameHeadRevCap === true
      && !e.explicitHumanStop && !e.isStrictAncestor && Boolean(targetHead) && e.stopHead === targetHead
      && (isReversibleTwoRoundCapReason(e.reason) || /^PR_ROUND_CAP$/i.test(e.reason.trim()));
    if (isSameHeadRevCap || latestOpenIds.has(bLow)) continue;
    const isTransient = !e.explicitHumanStop && (isTransientOrReversibleStop({ reason: e.reason, ...(e.explicitHumanStop ? { explicit_human_stop: true as const } : {}), ...(e.reversibleOptOut ? { reversible_opt_out: true as const } : {}), ...(e.transientRefusal ? { transient_refusal: true as const } : {}) }) || isAttemptScopedStopReason(e.reason));
    const isOpenSubstantive = (f: Finding) => f.classification === "substantive_blocker" && (f.status === "open" || f.status === "reopened" || f.status === "new_regression") && matchesId(f, bLow);
    const verifiedClosed = rounds.some((r, idx) => {
      if (!r.findings.some(f => f.classification === "substantive_blocker" && f.status === "verified_closed" && matchesId(f, bLow))) return false;
      if (r.findings.some(isOpenSubstantive)) return false;
      if (rounds.slice(idx + 1).some(later => later.findings.some(isOpenSubstantive))) return false;
      const rMs = Date.parse(r.evaluated_at_utc);
      const rHead = (r.evaluated_head_sha ?? "").toLowerCase();
      const rTree = (r.evaluated_tree_sha ?? "").toLowerCase();
      if (!e.stopTree || (targetTree && targetTree === e.stopTree)) return false;
      if (
        opts?.allowSameHeadRevCap === true && e.isStrictAncestor && isTransient && idx > 0
        && e.stopHead && rHead === e.stopHead && rTree === e.stopTree
        && Number.isFinite(e.stopAtMs) && Number.isFinite(rMs) && rMs <= e.stopAtMs
        && rounds.slice(0, idx).some(prev => Boolean(prev.evaluated_tree_sha) && prev.evaluated_tree_sha!.toLowerCase() !== rTree && prev.findings.some(isOpenSubstantive))
      ) return true;
      if (e.isStrictAncestor) {
        if (!isTransient && (!Number.isFinite(e.stopAtMs) || !Number.isFinite(rMs) || rMs <= e.stopAtMs)) return false;
        if (!rTree || rTree === e.stopTree) return false;
        if (gitAnc(cwd, env, e.stopHead, rHead) !== "yes" || rHead === e.stopHead) return false;
        if (targetHead && rHead !== targetHead && gitAnc(cwd, env, rHead, targetHead) !== "yes") return false;
        return true;
      }
      if (!Number.isFinite(e.stopAtMs) || !Number.isFinite(rMs) || rMs <= e.stopAtMs) return false;
      if (targetHead && rHead !== targetHead) return false;
      if (!rTree || rTree === e.stopTree) return false;
      return true;
    });
    if (!verifiedClosed && !unaccounted.includes(e.blocker)) unaccounted.push(e.blocker);
  }
  for (const b of summary.unresolved_blockers ?? []) {
    if (typeof b !== "string" || !b || b === "?::") continue;
    const bLow = b.toLowerCase();
    if (entryIds.has(bLow) || latestOpenIds.has(bLow)) continue;
    if (!unaccounted.includes(b)) unaccounted.push(b);
  }
  return unaccounted;
}
