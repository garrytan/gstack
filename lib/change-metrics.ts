/** Read-only linked-objective change metrics: successor-PR lineage, disjoint 3-way timing, competing outcomes. */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Env } from "./approval-record";
import { branchRoundsPath } from "./branch-review-rounds";
import { isFiniteNonNegative, mergeActiveIntervalsMs, parseIsoUtcMs, parsePrNumber, round6 } from "./review-convergence";
import { convergenceShadowPath, isSafePathUnderProjects, type ShadowConvergenceTelemetry } from "./review-convergence-shadow";
import { evaluateTaskContinuity, type TaskContinuityEvaluation } from "./review-task-continuity";
import { resolveStateRoot } from "./state-root";

export type ChangeOutcome = "merged" | "abandoned" | "open_right_censored" | "reverted";
export type AttemptState = "merged" | "closed_superseded" | "closed_abandoned" | "open" | "reverted";
export type ActiveBucket = "productive_core" | "scope_rework" | "avoidable_active";
export interface TimeIntervalInput { start_utc: string; end_utc: string; bucket?: ActiveBucket }
export interface ChangeAttemptInput { pr_number: number | null; branch: string; state: AttemptState; repo?: string; task_id?: string | null; objective_id?: string | null; supersedes_pr?: number | string | null; superseded_by_pr?: number | string | null; created_at_utc?: string | null; closed_or_merged_at_utc?: string | null; t_intent_or_first_edit_utc?: string | null; t_usable_release_utc?: string | null; cutoff_utc?: string | null; review_passes?: number; stop_reasons?: string[]; list_usd?: number | null; charged_usd?: number | null; active_intervals?: TimeIntervalInput[]; mechanical_wait_intervals?: Array<{ start_utc: string; end_utc: string }>; ci_wall_s?: number | null; review_wall_s?: number | null; reviewer_sum_minutes?: number | null; focused_verdict_unknown_treated_as_green?: number; shadow?: ShadowConvergenceTelemetry | null; continuity?: TaskContinuityEvaluation | null }
export interface DisjointTimingV1 { total_elapsed_s: number | null; active_execution_union_s: number; productive_core_s: number; scope_rework_s: number; avoidable_active_s: number; measured_mechanical_wait_s: number; unexplained_gap_s: number | null; avoidable_total_s: number; ci_wall_s: number | null; review_wall_s: number | null; reviewer_sum_minutes: number | null }
export interface WholeChangeRecordV1 { schema_version: 1; objective_id: string; repo: string; outcome: ChangeOutcome; attempts: Array<{ pr_number: number | null; branch: string; state: AttemptState; supersedes_pr: number | null; created_at_utc: string | null; closed_or_merged_at_utc: string | null; review_passes: number; stop_reasons: string[]; list_usd: number | null; charged_usd: number | null }>; timestamps: { t_intent_or_first_edit_utc: string | null; t_complete_or_censor_utc: string | null; t_merged_utc: string | null; t_usable_release_utc: string | null }; timing: DisjointTimingV1; cost: { list_usd: number | null; charged_usd: number | null }; retries: { superseded_attempt_count: number; total_review_passes: number; focused_verdict_unknown_treated_as_green: number }; observation_status: "complete" | "incomplete"; missing_fields: string[] }
export interface CostBucketSummary { n: number; unknown: number; total: number | null; mean: number | null; p50: number | null; p90: number | null }
export interface CompetingOutcomeSummary { total_objectives: number; counts: Record<ChangeOutcome, number>; observed_duration_count: number; unknown_duration_count: number; unknown_handoff_count: number; completion_probability: number | null; abandonment_rate: number | null; completed_time_s: { n: number; p50: number | null; p90: number | null; competing_risk_median_s: number | null }; cost: { list_usd: CostBucketSummary; charged_usd: CostBucketSummary }; timing_totals_s: { total_elapsed_s: number | null; active_execution_union_s: number; productive_core_s: number; scope_rework_s: number; avoidable_active_s: number; measured_mechanical_wait_s: number; unexplained_gap_s: number | null; avoidable_total_s: number } }

const MAX_BYTES = 8 * 1024 * 1024, OUTCOMES = new Set(["merged", "abandoned", "open_right_censored", "reverted"]), STATES = new Set(["merged", "closed_superseded", "closed_abandoned", "open", "reverted"]);
const toSec = (ms: number) => Math.round(ms) / 1000, round3 = (n: number) => Math.round(n * 1000) / 1000, numOrNull = (v: unknown): number | null => (isFiniteNonNegative(v) ? v : null);
const msOrNull = (iso: string | null | undefined): number | null => (typeof iso === "string" ? parseIsoUtcMs(iso) : null);
const prNum = (v: number | string | null | undefined): number | null => (typeof v === "number" ? (Number.isInteger(v) && v > 0 ? v : null) : parsePrNumber(v ?? null));
const sumOpt = (vals: Array<number | null>): number | null => (vals.length > 0 && vals.every((v) => v !== null) ? round6(vals.reduce((s, v) => s + v!, 0)) : null);
export const nearestRank = (sortedAsc: readonly number[], p: number): number | null => (sortedAsc.length === 0 || !Number.isFinite(p) || p <= 0 || p > 1 ? null : sortedAsc[Math.min(sortedAsc.length, Math.max(1, Math.ceil(p * sortedAsc.length))) - 1]!);
const clipPairs = (items: readonly { start_utc: string; end_utc: string }[], win: [number, number] | null): Array<[number, number]> => items.flatMap((it) => { const a = msOrNull(it.start_utc), b = msOrNull(it.end_utc); if (a === null || b === null || b <= a) return []; const lo = win ? Math.max(a, win[0]) : a, hi = win ? Math.min(b, win[1]) : b; return hi > lo ? [[lo, hi] as [number, number]] : []; });

export function computeDisjointTiming(args: { startMs: number | null; endMs: number | null; activeIntervals: readonly TimeIntervalInput[]; waitIntervals: readonly { start_utc: string; end_utc: string }[]; ciWallS?: number | null; reviewWallS?: number | null; reviewerSumMin?: number | null }): DisjointTimingV1 {
  const win: [number, number] | null = args.startMs !== null && args.endMs !== null && args.endMs >= args.startMs ? [args.startMs, args.endMs] : null;
  const prod = clipPairs(args.activeIntervals.filter((i) => !i.bucket || i.bucket === "productive_core"), win), rework = clipPairs(args.activeIntervals.filter((i) => i.bucket === "scope_rework"), win), avoid = clipPairs(args.activeIntervals.filter((i) => i.bucket === "avoidable_active"), win), wait = clipPairs(args.waitIntervals, win);
  const prodMs = mergeActiveIntervalsMs(prod), prMs = mergeActiveIntervalsMs([...prod, ...rework]), actMs = mergeActiveIntervalsMs([...prod, ...rework, ...avoid]), allMs = mergeActiveIntervalsMs([...prod, ...rework, ...avoid, ...wait]);
  const rewMs = Math.max(0, prMs - prodMs), avMs = Math.max(0, actMs - prMs), wMs = Math.max(0, allMs - actMs), totMs = win ? Math.round(win[1] - win[0]) : null, gapMs = totMs !== null ? Math.max(0, totMs - actMs - wMs) : null;
  return { total_elapsed_s: totMs !== null ? toSec(totMs) : null, active_execution_union_s: toSec(actMs), productive_core_s: toSec(prodMs), scope_rework_s: toSec(rewMs), avoidable_active_s: toSec(avMs), measured_mechanical_wait_s: toSec(wMs), unexplained_gap_s: gapMs !== null ? toSec(gapMs) : null, avoidable_total_s: toSec(avMs + wMs), ci_wall_s: numOrNull(args.ciWallS), review_wall_s: numOrNull(args.reviewWallS), reviewer_sum_minutes: numOrNull(args.reviewerSumMin) };
}
export function validateWholeChangeRecord(rec: WholeChangeRecordV1): { ok: boolean; errors: string[] } {
  if (!rec || typeof rec !== "object" || !OUTCOMES.has(rec.outcome) || !rec.timing || !rec.timestamps || !rec.retries || !rec.cost || !Array.isArray(rec.attempts)) return { ok: false, errors: ["malformed_record"] };
  const e: string[] = [], t = rec.timing;
  if (rec.retries.focused_verdict_unknown_treated_as_green !== 0) e.push("focused_verdict_unknown_treated_as_green");
  if ((msOrNull(rec.timestamps.t_intent_or_first_edit_utc) === null || msOrNull(rec.timestamps.t_complete_or_censor_utc) === null) && (t.total_elapsed_s !== null || t.unexplained_gap_s !== null)) e.push("missing_timestamp_coerced");
  if ([t.active_execution_union_s, t.productive_core_s, t.scope_rework_s, t.avoidable_active_s, t.measured_mechanical_wait_s, t.avoidable_total_s, ...(t.total_elapsed_s !== null ? [t.total_elapsed_s] : []), ...(t.unexplained_gap_s !== null ? [t.unexplained_gap_s] : [])].some((n) => !isFiniteNonNegative(n))) e.push("negative_or_nonfinite_timing");
  if (Math.abs(t.productive_core_s + t.scope_rework_s + t.avoidable_active_s - t.active_execution_union_s) > 1e-6) e.push("active_union_partition_mismatch");
  if (Math.abs(t.avoidable_active_s + t.measured_mechanical_wait_s - t.avoidable_total_s) > 1e-6) e.push("avoidable_total_mismatch");
  if (t.total_elapsed_s !== null && (t.unexplained_gap_s === null || Math.abs(t.active_execution_union_s + t.measured_mechanical_wait_s + t.unexplained_gap_s - t.total_elapsed_s) > 1e-6)) e.push("three_way_timing_partition_mismatch");
  return { ok: e.length === 0, errors: e };
}
export function linkObjectiveLineages(attempts: readonly ChangeAttemptInput[], cutoffUtc?: string | null): WholeChangeRecordV1[] {
  const n = attempts.length, parent = Array.from({ length: n }, (_, i) => i), find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x]!))), union = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
  const prIdx = new Map<string, number>(), objIdx = new Map<string, number>(), brIdx = new Map<string, number>(), supPrs = new Set<string>(), repoOf = (a: ChangeAttemptInput) => a.repo?.trim() || a.shadow?.lineage.repo || "unknown";
  const linkKey = (m: Map<string, number>, k: string, i: number) => { const prev = m.get(k); prev !== undefined ? union(prev, i) : m.set(k, i); };
  attempts.forEach((a, i) => {
    const r = repoOf(a), p = prNum(a.pr_number), k = (a.objective_id || a.task_id || a.continuity?.task_id || "").trim(), br = (a.branch || "").trim();
    if (p !== null) prIdx.set(`${r}#${p}`, i); if (k) linkKey(objIdx, `${r}:${k}`, i); if (br && !brIdx.has(`${r}:${br}`)) brIdx.set(`${r}:${br}`, i);
  });
  attempts.forEach((a, i) => {
    const r = repoOf(a), nextPr = prNum(a.superseded_by_pr), predBr = a.continuity?.predecessor_branch?.trim();
    for (const ref of [prNum(a.supersedes_pr), prNum(a.shadow?.lineage.supersedes_pr)]) if (ref !== null) { supPrs.add(`${r}#${ref}`); const j = prIdx.get(`${r}#${ref}`); if (j !== undefined) union(j, i); }
    if (nextPr !== null) { const p = prNum(a.pr_number); if (p !== null) supPrs.add(`${r}#${p}`); const j = prIdx.get(`${r}#${nextPr}`); if (j !== undefined) union(j, i); }
    if (predBr) { const j = brIdx.get(`${r}:${predBr}`); if (j !== undefined) union(j, i); }
  });
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) { const r = find(i), g = groups.get(r); if (g) g.push(i); else groups.set(r, [i]); }
  return [...groups.values()].map((idxs) => {
    const sorted = idxs.map((i) => ({ i, a: attempts[i]! })).sort((x, y) => (msOrNull(x.a.t_intent_or_first_edit_utc) ?? msOrNull(x.a.created_at_utc) ?? Infinity) - (msOrNull(y.a.t_intent_or_first_edit_utc) ?? msOrNull(y.a.created_at_utc) ?? Infinity) || (prNum(x.a.pr_number) ?? Infinity) - (prNum(y.a.pr_number) ?? Infinity) || x.i - y.i).map((x) => x.a);
    const repo = repoOf(sorted.find((a) => repoOf(a) !== "unknown") ?? sorted[0]!), explicitId = sorted.map((a) => (a.objective_id || a.task_id || a.continuity?.task_id || "").trim()).find(Boolean), firstPr = sorted.map((a) => prNum(a.pr_number)).find((p) => p !== null);
    const outcome: ChangeOutcome = sorted.some((a) => a.state === "reverted") ? "reverted" : sorted.some((a) => a.state === "merged") ? "merged" : sorted.some((a) => a.state === "open") ? "open_right_censored" : "abandoned";
    const intentMs = sorted.map((a) => msOrNull(a.t_intent_or_first_edit_utc) ?? msOrNull(a.shadow?.timing.objective_started_at_utc)).filter((m): m is number => m !== null), startMs = intentMs.length ? Math.min(...intentMs) : null;
    const mergedMs = sorted.filter((a) => a.state === "merged" || a.state === "reverted").map((a) => msOrNull(a.closed_or_merged_at_utc)).filter((m): m is number => m !== null), tMergedMs = mergedMs.length ? Math.max(...mergedMs) : null;
    const closedMs = sorted.map((a) => msOrNull(a.closed_or_merged_at_utc)).filter((m): m is number => m !== null), cutMs = [...sorted.map((a) => msOrNull(a.cutoff_utc) ?? msOrNull(a.shadow?.recorded_at_utc)), msOrNull(cutoffUtc)].filter((m): m is number => m !== null);
    const endMs = outcome === "merged" || outcome === "reverted" ? tMergedMs : outcome === "abandoned" ? (closedMs.length ? Math.max(...closedMs) : null) : (cutMs.length ? Math.max(...cutMs) : null);
    const relMs = sorted.map((a) => msOrNull(a.t_usable_release_utc)).filter((m): m is number => m !== null), activeIntervals: TimeIntervalInput[] = sorted.flatMap((a) => a.active_intervals ?? []);
    if (activeIntervals.length === 0 && startMs !== null) { const shAct = sorted.map((a) => numOrNull(a.shadow?.timing.active_execution_ms)).filter((v): v is number => v !== null && v > 0); if (shAct.length) activeIntervals.push({ start_utc: new Date(startMs).toISOString(), end_utc: new Date(startMs + Math.max(...shAct)).toISOString(), bucket: "productive_core" }); }
    const listUsd = sumOpt(sorted.map((a) => numOrNull(a.list_usd ?? a.shadow?.cost.decision_point_cumulative_list_usd))), chargedUsd = sumOpt(sorted.map((a) => numOrNull(a.charged_usd ?? a.shadow?.cost.decision_point_cumulative_charged_usd)));
    const timing = computeDisjointTiming({ startMs, endMs, activeIntervals, waitIntervals: sorted.flatMap((a) => a.mechanical_wait_intervals ?? []), ciWallS: sumOpt(sorted.map((a) => numOrNull(a.ci_wall_s))), reviewWallS: sumOpt(sorted.map((a) => numOrNull(a.review_wall_s))), reviewerSumMin: sumOpt(sorted.map((a) => numOrNull(a.reviewer_sum_minutes))) });
    const missing = [...(startMs === null ? ["timestamps.t_intent_or_first_edit_utc"] : []), ...(endMs === null ? ["timestamps.t_complete_or_censor_utc"] : []), ...(timing.total_elapsed_s === null ? ["timing.total_elapsed_s"] : []), ...(listUsd === null ? ["cost.list_usd"] : []), ...(chargedUsd === null ? ["cost.charged_usd"] : [])];
    const norm = sorted.map((a) => { const p = prNum(a.pr_number); return { pr_number: p, branch: a.branch, state: (a.state === "closed_abandoned" && p !== null && supPrs.has(`${repo}#${p}`) ? "closed_superseded" : a.state) as AttemptState, supersedes_pr: prNum(a.supersedes_pr ?? a.shadow?.lineage.supersedes_pr), created_at_utc: a.created_at_utc ?? null, closed_or_merged_at_utc: a.closed_or_merged_at_utc ?? null, review_passes: Math.max(0, Math.round(a.review_passes ?? a.shadow?.completed_rounds ?? 0)), stop_reasons: [...(a.stop_reasons ?? [])], list_usd: numOrNull(a.list_usd ?? a.shadow?.cost.decision_point_cumulative_list_usd), charged_usd: numOrNull(a.charged_usd ?? a.shadow?.cost.decision_point_cumulative_charged_usd) }; });
    return { schema_version: 1, objective_id: explicitId || (firstPr != null ? `${repo}#${firstPr}` : `${repo}:${sorted[0]!.branch}`), repo, outcome, attempts: norm, timestamps: { t_intent_or_first_edit_utc: startMs !== null ? new Date(startMs).toISOString() : null, t_complete_or_censor_utc: endMs !== null ? new Date(endMs).toISOString() : null, t_merged_utc: tMergedMs !== null ? new Date(tMergedMs).toISOString() : null, t_usable_release_utc: relMs.length ? new Date(Math.max(...relMs)).toISOString() : null }, timing, cost: { list_usd: listUsd, charged_usd: chargedUsd }, retries: { superseded_attempt_count: norm.filter((a) => a.state === "closed_superseded").length, total_review_passes: norm.reduce((s, a) => s + a.review_passes, 0), focused_verdict_unknown_treated_as_green: sorted.reduce((s, a) => s + (a.focused_verdict_unknown_treated_as_green ?? 0), 0) }, observation_status: missing.length === 0 ? "complete" : "incomplete", missing_fields: missing };
  });
}
const summarizeCost = (vals: readonly (number | null)[], total: number): CostBucketSummary => { const k = vals.filter((v): v is number => isFiniteNonNegative(v)).sort((a, b) => a - b), s = k.reduce((a, v) => a + v, 0); return { n: k.length, unknown: total - k.length, total: k.length ? round6(s) : null, mean: k.length ? round6(s / k.length) : null, p50: nearestRank(k, 0.5), p90: nearestRank(k, 0.9) }; };
export function summarizeCompetingOutcomes(records: readonly WholeChangeRecordV1[]): CompetingOutcomeSummary {
  const counts: Record<ChangeOutcome, number> = { merged: 0, abandoned: 0, open_right_censored: 0, reverted: 0 }, completed: number[] = [], obs: Array<{ t: number; ev: 0 | 1 | 2 | 3 }> = [];
  let unkH = 0, unkD = 0, totS = 0, gapS = 0, actS = 0, prodS = 0, rewS = 0, avActS = 0, wS = 0, avTotS = 0, surv = 1, cifComp = 0, cifAband = 0, crMed: number | null = null;
  for (const r of records) {
    counts[r.outcome] += 1; if (r.timestamps.t_intent_or_first_edit_utc === null) unkH += 1;
    if (r.timing.total_elapsed_s === null) { unkD += 1; continue; }
    totS += r.timing.total_elapsed_s; gapS += r.timing.unexplained_gap_s ?? 0; actS += r.timing.active_execution_union_s; prodS += r.timing.productive_core_s; rewS += r.timing.scope_rework_s; avActS += r.timing.avoidable_active_s; wS += r.timing.measured_mechanical_wait_s; avTotS += r.timing.avoidable_total_s;
    const ev = r.outcome === "merged" ? 1 : r.outcome === "abandoned" ? 2 : r.outcome === "reverted" ? 3 : 0;
    obs.push({ t: r.timing.total_elapsed_s, ev }); if (ev === 1) completed.push(r.timing.total_elapsed_s);
  }
  completed.sort((a, b) => a - b);
  for (const t of [...new Set(obs.filter((o) => o.ev !== 0).map((o) => o.t))].sort((a, b) => a - b)) {
    const atRisk = obs.filter((o) => o.t >= t).length; if (atRisk <= 0) break;
    const d1 = obs.filter((o) => o.t === t && o.ev === 1).length, d2 = obs.filter((o) => o.t === t && o.ev === 2).length, d3 = obs.filter((o) => o.t === t && o.ev === 3).length;
    cifComp += surv * (d1 / atRisk); cifAband += surv * (d2 / atRisk); if (crMed === null && cifComp >= 0.5 - 1e-12) crMed = t; surv *= 1 - (d1 + d2 + d3) / atRisk;
  }
  return { total_objectives: records.length, counts, observed_duration_count: obs.length, unknown_duration_count: unkD, unknown_handoff_count: unkH, completion_probability: obs.length ? round6(cifComp) : null, abandonment_rate: obs.length ? round6(cifAband) : null, completed_time_s: { n: completed.length, p50: nearestRank(completed, 0.5), p90: nearestRank(completed, 0.9), competing_risk_median_s: crMed }, cost: { list_usd: summarizeCost(records.map((r) => r.cost.list_usd), records.length), charged_usd: summarizeCost(records.map((r) => r.cost.charged_usd), records.length) }, timing_totals_s: { total_elapsed_s: obs.length ? round3(totS) : null, active_execution_union_s: round3(actS), productive_core_s: round3(prodS), scope_rework_s: round3(rewS), avoidable_active_s: round3(avActS), measured_mechanical_wait_s: round3(wS), unexplained_gap_s: obs.length ? round3(gapS) : null, avoidable_total_s: round3(avTotS) } };
}
const readLatestShadow = (env: Env, slug: string, branch: string): ShadowConvergenceTelemetry | null => { const sf = convergenceShadowPath(env, slug, branch); if (!isSafePathUnderProjects(resolveStateRoot(env), sf)) return null; try { const st = fs.lstatSync(sf); if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_BYTES) return null; let last: ShadowConvergenceTelemetry | null = null; for (const ln of fs.readFileSync(sf, "utf8").split("\n")) if (ln.trim()) try { last = JSON.parse(ln) as ShadowConvergenceTelemetry; } catch {} return last; } catch { return null; } };
export function projectRepoChangeMetrics(cwd: string, env: Env = process.env, opts: { base?: string; branch?: string; inputPath?: string; cutoffUtc?: string } = {}): { ok: true; records: WholeChangeRecordV1[]; summary: CompetingOutcomeSummary } | { ok: false; error: string } {
  if (opts.cutoffUtc !== undefined && msOrNull(opts.cutoffUtc) === null) return { ok: false, error: "invalid --cutoff ISO UTC timestamp" };
  if (opts.inputPath) {
    try {
      const abs = path.resolve(cwd, opts.inputPath), st = fs.lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BYTES) return { ok: false, error: "input must be a regular non-symlink file <= 8 MiB" };
      const raw = fs.readFileSync(abs, "utf8").trim(); let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { parsed = raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)); }
      const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as { records?: unknown; attempts?: unknown } : null;
      const items = Array.isArray(parsed) ? parsed : Array.isArray(obj?.records) ? obj.records : Array.isArray(obj?.attempts) ? obj.attempts : null;
      if (!items || items.some((x) => !x || typeof x !== "object" || Array.isArray(x))) return { ok: false, error: "input must contain JSON object rows" };
      const isRecs = items.length > 0 && items.every((x) => (x as { schema_version?: unknown }).schema_version === 1);
      if (!isRecs && items.some((x) => typeof (x as { branch?: unknown }).branch !== "string" || !STATES.has(String((x as { state?: unknown }).state ?? "")))) return { ok: false, error: "attempt rows require string branch and valid state" };
      const records = isRecs ? (items as WholeChangeRecordV1[]) : linkObjectiveLineages(items as ChangeAttemptInput[], opts.cutoffUtc);
      const bad = records.flatMap((r) => validateWholeChangeRecord(r).errors);
      return bad.length ? { ok: false, error: `invalid record: ${bad[0]}` } : { ok: true, records, summary: summarizeCompetingOutcomes(records) };
    } catch (e) { return { ok: false, error: (e as Error).message }; }
  }
  const ev = evaluateTaskContinuity(cwd, env, { base: opts.base, branch: opts.branch });
  if (!ev) return { ok: false, error: "unable to read git revision" };
  const loc = branchRoundsPath(cwd, env, opts.branch), curSh = readLatestShadow(env, loc.slug, ev.current_branch), predSh = ev.predecessor_branch ? readLatestShadow(env, loc.slug, ev.predecessor_branch) : null, attempts: ChangeAttemptInput[] = [];
  const predL = numOrNull(predSh?.cost.decision_point_cumulative_list_usd), curL = numOrNull(curSh?.cost.decision_point_cumulative_list_usd), predC = numOrNull(predSh?.cost.decision_point_cumulative_charged_usd), curC = numOrNull(curSh?.cost.decision_point_cumulative_charged_usd);
  if (ev.predecessor_branch) attempts.push({ pr_number: predSh?.lineage.pr_number ?? null, branch: ev.predecessor_branch, state: "closed_superseded", repo: loc.slug, task_id: ev.task_id, review_passes: ev.carried_history?.rounds ?? predSh?.completed_rounds ?? 0, list_usd: predL, charged_usd: predC, shadow: predSh });
  if (curSh || ev.task_id || ev.predecessor_branch) attempts.push({ pr_number: curSh?.lineage.pr_number ?? null, branch: ev.current_branch, state: "open", repo: loc.slug, task_id: ev.task_id, cutoff_utc: opts.cutoffUtc ?? curSh?.recorded_at_utc ?? null, list_usd: curL !== null && predL !== null ? round6(Math.max(0, curL - predL)) : curL, charged_usd: curC !== null && predC !== null ? round6(Math.max(0, curC - predC)) : curC, shadow: curSh, continuity: ev });
  const records = linkObjectiveLineages(attempts, opts.cutoffUtc);
  return { ok: true, records, summary: summarizeCompetingOutcomes(records) };
}
export const formatChangeMetricsScorecard = (s: CompetingOutcomeSummary): string => { const f = (v: number | null) => (v === null ? "unknown" : String(v)), t = s.timing_totals_s; return [`CHANGE_METRICS: objectives=${s.total_objectives} merged=${s.counts.merged} abandoned=${s.counts.abandoned} open=${s.counts.open_right_censored} reverted=${s.counts.reverted} unknown_handoff=${s.unknown_handoff_count}`, `COMPETING_OUTCOMES: completion_prob=${f(s.completion_probability)} abandonment_rate=${f(s.abandonment_rate)} completed_p50_s=${f(s.completed_time_s.p50)} completed_p90_s=${f(s.completed_time_s.p90)} competing_median_s=${f(s.completed_time_s.competing_risk_median_s)}`, `DISJOINT_TIMING_TOTALS_S: total=${f(t.total_elapsed_s)} active_union=${t.active_execution_union_s} (productive=${t.productive_core_s} rework=${t.scope_rework_s} avoidable_active=${t.avoidable_active_s}) mech_wait=${t.measured_mechanical_wait_s} gap=${f(t.unexplained_gap_s)} avoidable_total=${t.avoidable_total_s}`, `COST_USD: list_total=${f(s.cost.list_usd.total)} list_p50=${f(s.cost.list_usd.p50)} charged_total=${f(s.cost.charged_usd.total)} charged_p50=${f(s.cost.charged_usd.p50)}`].join("\n"); };
