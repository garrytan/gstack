/** Pure deterministic defect identity tracking separated from progress counters. */
import { createHash } from "node:crypto";
import { constants as fsConstants, closeSync, lstatSync, openSync, writeSync } from "node:fs";

export const DEFECT_IDENTITY_GATE_ENV = "GSTACK_DEFECT_IDENTITY_GATE" as const;
export const DEFECT_IDENTITY_GATE_EXPIRES_ENV = "GSTACK_DEFECT_IDENTITY_GATE_EXPIRES_AT" as const;
export const DEFECT_IDENTITY_SHADOW_LOG_ENV = "GSTACK_DEFECT_IDENTITY_SHADOW_LOG" as const;
export const SPEED_TRIAL_ENV = "GSTACK_SPEED_TRIAL" as const;
export const SPEED_TRIAL_EXPIRES_ENV = "GSTACK_SPEED_TRIAL_EXPIRES_AT" as const;
export type DefectLifecycle = "never_resolved" | "verified_closed" | "reopened";
export type DefectSeverity = "critical" | "high" | "medium" | "low" | "advisory";
export interface DefectIdentityGatePolicy { mode: "shadow" | "live_gate"; liveGating: boolean; shadowEmission: true; source: "default_off" | "explicit_off" | "explicit_gate" | "speed_trial" | "ttl_invalid" | "ttl_expired"; expiresAtUtc: string | null }
export interface DefectIdentityRecord { defect_id: string; root_cause_id: string; aliases: string[]; severity: DefectSeverity; lifecycle: DefectLifecycle; ever_closed: boolean; reopen_count: number; is_regression: boolean; caused_by_defect_id: string | null; cascade_root_id: string | null; cascade_depth: number; origin_path: string; current_path: string; current_line: number | null; first_seen_round: number; last_seen_round: number; last_open_tree_sha: string | null; seen_branches: string[]; seen_heads: string[]; preserved_across_reset: boolean }
export interface DefectProgressCounters { rounds_observed: number; total_findings_seen: number; verified_closures: number; new_defects: number; reset_count: number; last_reset_at_utc: string | null }
export interface DefectTrackingState { schema_version: 1; defects: Record<string, DefectIdentityRecord>; aliases: Record<string, string>; path_aliases: Record<string, string>; last_round_number: number; last_tree_sha: string | null; awaiting_post_reset_accounting: boolean; omitted_unresolved_critical_ids: string[]; progress: DefectProgressCounters }
export interface DefectReviewRound { round_number: number; branch?: string; head_sha?: string; tree_sha?: string; file_renames?: Record<string, string>; findings: ReadonlyArray<Record<string, unknown>> }
export interface RegressionCascade { root_defect_id: string; chain_ids: string[]; open_ids: string[]; depth: number }
export interface DefectIdentitySummary { total_defects: number; open_ids: string[]; never_resolved_ids: string[]; reopened_ids: string[]; verified_closed_ids: string[]; unresolved_critical_ids: string[]; omitted_unresolved_critical_ids: string[]; open_regression_ids: string[]; regression_cascades: RegressionCascade[]; preserved_across_reset_ids: string[] }
export interface DefectIdentityGateOptions { env?: NodeJS.ProcessEnv; nowMs?: number; priorState?: DefectTrackingState; branch?: string; fileRenamesByPass?: Record<number, Record<string, string>>; onShadow?: (evaluation: DefectIdentityEvaluation) => void; shadowLogPath?: string }
export interface DefectIdentityEvaluation { policy: DefectIdentityGatePolicy; state: DefectTrackingState; summary: DefectIdentitySummary; blocked: boolean; reason: string | null }

const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const TRUTHY = new Set(["1", "true", "on", "yes"]);
const SEV_RANK: Record<DefectSeverity, number> = { advisory: 0, low: 1, medium: 2, high: 3, critical: 4 };
const SEV_MAP: Record<string, DefectSeverity> = { critical: "critical", p0: "critical", high: "high", p1: "high", medium: "medium", p2: "medium", low: "low", p3: "low", advisory: "advisory", informational: "advisory", info: "advisory", nit: "advisory" };
const CONTINUATION_KEYS = ["defect_id", "renamed_from", "previous_root_cause_id", "replaces_root_cause_id", "root_cause_id", "root_cause", "canonical_root_cause"] as const;
const CAUSAL_KEYS = ["caused_by_defect_id", "regression_of", "introduced_by_fix_for"] as const;
const FALLBACK_ID_KEYS = ["fingerprint", "ledger_id", "finding_id", "id"] as const;
const normStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const normText = (v: unknown): string => normStr(v).toLowerCase().replace(/\s+/g, " ");
const normPath = (v: unknown): string => normStr(v).replace(/\\/g, "/").replace(/^\.\//, "");
const getOwn = <T>(obj: Record<string, T>, key: string): T | undefined => (Object.hasOwn(obj, key) ? obj[key] : undefined);
const setOwn = <T>(obj: Record<string, T>, key: string, value: T): void => { Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true }); };
const pushUnique = (list: string[], value: string | undefined): void => { if (value && !list.includes(value)) list.push(value); };

export function resolveDefectIdentityGatePolicy(env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): DefectIdentityGatePolicy {
  const mk = (liveGating: boolean, source: DefectIdentityGatePolicy["source"], expiresAtUtc: string | null = null): DefectIdentityGatePolicy => ({ mode: liveGating ? "live_gate" : "shadow", liveGating, shadowEmission: true, source, expiresAtUtc });
  const checkTtl = (rawExp: string, okSource: "explicit_gate" | "speed_trial"): DefectIdentityGatePolicy => {
    const expMs = ISO_TZ_RE.test(rawExp) ? Date.parse(rawExp) : Number.NaN;
    return !Number.isFinite(expMs) || !Number.isFinite(nowMs) ? mk(false, "ttl_invalid") : expMs > nowMs ? mk(true, okSource, rawExp) : mk(false, "ttl_expired", rawExp);
  };
  const rawGate = normText(env[DEFECT_IDENTITY_GATE_ENV]);
  if (rawGate) return !TRUTHY.has(rawGate) ? mk(false, "explicit_off") : normStr(env[DEFECT_IDENTITY_GATE_EXPIRES_ENV]) ? checkTtl(normStr(env[DEFECT_IDENTITY_GATE_EXPIRES_ENV]), "explicit_gate") : mk(true, "explicit_gate");
  return TRUTHY.has(normText(env[SPEED_TRIAL_ENV])) ? checkTtl(normStr(env[SPEED_TRIAL_EXPIRES_ENV]), "speed_trial") : mk(false, "default_off");
}
export const isDefectIdentityGateEnabled = (env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): boolean => resolveDefectIdentityGatePolicy(env, nowMs).liveGating;
export const createDefectTrackingState = (): DefectTrackingState => ({
  schema_version: 1, defects: {}, aliases: {}, path_aliases: {}, last_round_number: 0, last_tree_sha: null, awaiting_post_reset_accounting: false, omitted_unresolved_critical_ids: [],
  progress: { rounds_observed: 0, total_findings_seen: 0, verified_closures: 0, new_defects: 0, reset_count: 0, last_reset_at_utc: null },
});

function resolveOriginPath(filePath: string, pathAliases: Record<string, string>): string {
  let cur = normPath(filePath);
  for (const seen = new Set<string>(); cur && Object.hasOwn(pathAliases, cur) && !seen.has(cur); cur = getOwn(pathAliases, cur)!) seen.add(cur);
  return cur;
}
function registerPathRename(oldRaw: string, newRaw: string, state: DefectTrackingState): void {
  const oldP = normPath(oldRaw), newP = normPath(newRaw);
  if (!oldP || !newP || oldP === newP) return;
  const origin = resolveOriginPath(oldP, state.path_aliases);
  if (newP === origin) { if (Object.hasOwn(state.path_aliases, newP)) delete state.path_aliases[newP]; } else setOwn(state.path_aliases, newP, origin);
  for (const rec of Object.values(state.defects)) if (rec.current_path === oldP) rec.current_path = newP;
}
function resolveDefectKey(raw: Record<string, unknown>, originPath: string, state: DefectTrackingState, roundNum: number, idx: number): { id: string; rootCause: string; aliases: string[]; semKey: string | null } {
  const cat = normText(raw.category), sym = normText(raw.symbol) || normText(raw.rule_id), text = normText(raw.summary) || normText(raw.title), cause = CAUSAL_KEYS.map((k) => normStr(raw[k])).find(Boolean) ?? "";
  const semKey = sym || text ? `sem:${createHash("sha256").update(`${originPath}\0${cat}\0${sym}\0${text}${cause ? `\0${cause}` : ""}`).digest("hex").slice(0, 16)}` : null;
  const fp = normStr(raw.defect_fingerprint) ? `fp:${normStr(raw.defect_fingerprint).toLowerCase()}` : "";
  const explicit = [...CONTINUATION_KEYS.map((k) => normStr(raw[k])), fp, ...FALLBACK_ID_KEYS.map((k) => normStr(raw[k])).filter((v) => v && v !== "?::")].filter(Boolean);
  if (explicit.length > 0) {
    const id = explicit.map((a) => getOwn(state.aliases, a)).find((m): m is string => Boolean(m && getOwn(state.defects, m))) ?? explicit[0]!;
    return { id, rootCause: normStr(raw.root_cause_id) || id, aliases: [...new Set([id, ...explicit])], semKey };
  }
  if (semKey) { const mapped = getOwn(state.aliases, semKey), id = mapped && getOwn(state.defects, mapped) ? mapped : semKey; return { id, rootCause: id, aliases: [...new Set([id, semKey])], semKey }; }
  const anon = `loc:${originPath}:${raw.line ?? ""}:${cat}:r${roundNum}#${idx}`;
  return { id: anon, rootCause: anon, aliases: [anon], semKey: null };
}
export function applyReviewRound(prevState: DefectTrackingState, round: DefectReviewRound): DefectTrackingState {
  const next: DefectTrackingState = structuredClone(prevState);
  for (const [oldP, newP] of Object.entries(round.file_renames ?? {})) registerPathRename(oldP, newP, next);
  const roundReset = next.last_round_number > 0 && round.round_number <= next.last_round_number;
  if (roundReset) { next.awaiting_post_reset_accounting = true; for (const d of Object.values(next.defects)) if (d.lifecycle !== "verified_closed") d.preserved_across_reset = true; }
  const wasClosedBefore = new Set(Object.values(next.defects).filter((d) => d.lifecycle === "verified_closed").map((d) => d.defect_id)), wasEverClosedBefore = new Set(Object.values(next.defects).filter((d) => d.ever_closed).map((d) => d.defect_id));
  const treeSha = normStr(round.tree_sha).toLowerCase() || null, branch = normStr(round.branch), headSha = normStr(round.head_sha).toLowerCase();
  const seen = new Set<string>(), openedThisRound = new Set<string>(), closedByOrigin = new Map<string, string[]>(), regLinks: Array<{ id: string; raw: Record<string, unknown>; originPath: string }> = [];
  let substantive = 0;
  for (let idx = 0; idx < round.findings.length; idx += 1) {
    const raw = round.findings[idx]!, sev = getOwn(SEV_MAP, (normStr(raw.severity_tier) || normStr(raw.severity)).replace(/^\[|\]$/g, "").toLowerCase()) ?? (raw.blocking === true ? "high" : "medium");
    if ((sev === "advisory" && raw.blocking !== true) || (raw.blocking === false && sev !== "critical")) continue;
    substantive += 1;
    const curPath = normPath(raw.path ?? raw.file ?? ""), prevPath = normPath(raw.previous_path);
    if (prevPath && curPath) registerPathRename(prevPath, curPath, next);
    const originPath = resolveOriginPath(curPath, next.path_aliases);
    const { id, rootCause, aliases, semKey } = resolveDefectKey(raw, originPath, next, round.round_number, idx);
    const st = normText(raw.status), act = normText(raw.action), disp = normText(raw.disposition);
    const isReopened = raw.reopened === true || st === "reopened" || act === "reopened";
    const isRegression = raw.is_regression === true || st === "new_regression" || CAUSAL_KEYS.some((k) => Boolean(normStr(raw[k])));
    const isClosed = !isReopened && st !== "new_regression" && st !== "open" && act !== "open" && disp !== "open" && act !== "fixed" && act !== "auto-fixed" && (st === "verified_closed" || st === "closed" || st === "resolved" || act === "closed" || act === "resolved" || (!st && !act && disp === "resolved"));
    const line = typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line > 0 ? raw.line : null, rec = getOwn(next.defects, id);
    if (!rec) {
      setOwn(next.defects, id, { defect_id: id, root_cause_id: rootCause, aliases: [...aliases], severity: sev, lifecycle: isClosed ? "verified_closed" : isReopened ? "reopened" : "never_resolved", ever_closed: isClosed || isReopened, reopen_count: isReopened ? 1 : 0, is_regression: isRegression, caused_by_defect_id: null, cascade_root_id: isRegression ? id : null, cascade_depth: isRegression ? 1 : 0, origin_path: originPath, current_path: curPath || originPath, current_line: line, first_seen_round: round.round_number, last_seen_round: round.round_number, last_open_tree_sha: isClosed ? null : treeSha, seen_branches: branch ? [branch] : [], seen_heads: headSha ? [headSha] : [], preserved_across_reset: false });
      next.progress.new_defects += 1;
      if (isClosed) { next.progress.verified_closures += 1; (closedByOrigin.get(originPath) ?? closedByOrigin.set(originPath, []).get(originPath)!).push(id); } else openedThisRound.add(id);
    } else {
      const sameOpenTree = Boolean(treeSha && rec.last_open_tree_sha === treeSha);
      if (isClosed && !sameOpenTree && !openedThisRound.has(id)) {
        if (rec.lifecycle !== "verified_closed") { next.progress.verified_closures += 1; (closedByOrigin.get(originPath) ?? closedByOrigin.set(originPath, []).get(originPath)!).push(id); }
        rec.lifecycle = "verified_closed"; rec.ever_closed = true; rec.preserved_across_reset = false;
      } else if (!isClosed) {
        openedThisRound.add(id);
        if (wasClosedBefore.has(id) || isReopened) { if (rec.lifecycle === "verified_closed" || rec.reopen_count === 0) rec.reopen_count += 1; rec.lifecycle = "reopened"; rec.ever_closed = true; }
        else if (rec.lifecycle === "verified_closed") { const priorEver = wasEverClosedBefore.has(id); rec.lifecycle = priorEver ? "reopened" : "never_resolved"; rec.ever_closed = priorEver; next.progress.verified_closures = Math.max(0, next.progress.verified_closures - 1); const list = closedByOrigin.get(originPath); if (list) closedByOrigin.set(originPath, list.filter((x) => x !== id)); }
        if (treeSha) rec.last_open_tree_sha = treeSha;
      }
      if (SEV_RANK[sev] > SEV_RANK[rec.severity]) rec.severity = sev;
      if (curPath) rec.current_path = curPath; if (line !== null) rec.current_line = line;
      rec.last_seen_round = round.round_number; pushUnique(rec.seen_branches, branch); pushUnique(rec.seen_heads, headSha);
      for (const a of aliases) pushUnique(rec.aliases, a);
    }
    for (const a of getOwn(next.defects, id)!.aliases) setOwn(next.aliases, a, id);
    if (semKey) setOwn(next.aliases, semKey, !Object.hasOwn(next.aliases, semKey) ? id : (getOwn(next.aliases, semKey) === id ? id : ""));
    seen.add(id); if (isRegression) regLinks.push({ id, raw, originPath });
  }
  for (const { id, raw, originPath } of regLinks) {
    const rec = getOwn(next.defects, id)!, rawParent = CAUSAL_KEYS.map((k) => normStr(raw[k])).find(Boolean) || normStr(raw.parent_root_cause_id), closed = closedByOrigin.get(originPath) ?? [];
    const parentId = rawParent ? (getOwn(next.aliases, rawParent) || rawParent) : (closed.length === 1 && closed[0] !== id ? closed[0]! : null);
    rec.is_regression = true; if (parentId && parentId !== id) rec.caused_by_defect_id = parentId;
  }
  for (const { id } of regLinks) {
    const rec = getOwn(next.defects, id)!;
    if (!rec.caused_by_defect_id) { rec.cascade_root_id = rec.cascade_root_id ?? id; rec.cascade_depth = Math.max(rec.cascade_depth, 1); continue; }
    let cur: string | null = rec.caused_by_defect_id, root = rec.caused_by_defect_id, depth = 1;
    for (const guard = new Set<string>([id]); cur && !guard.has(cur); ) { guard.add(cur); root = cur; const pRec: DefectIdentityRecord | undefined = getOwn(next.defects, cur); if (!pRec?.caused_by_defect_id) break; cur = pRec.caused_by_defect_id; depth += 1; }
    rec.cascade_root_id = root; rec.cascade_depth = depth;
  }
  const omitted = new Set<string>(next.omitted_unresolved_critical_ids.filter((id) => { const d = getOwn(next.defects, id); return Boolean(d && d.severity === "critical" && d.lifecycle !== "verified_closed" && !seen.has(id)); }));
  if (next.awaiting_post_reset_accounting || roundReset || Boolean(treeSha && next.last_tree_sha && treeSha === next.last_tree_sha)) for (const d of Object.values(next.defects)) if (d.severity === "critical" && d.lifecycle !== "verified_closed" && !seen.has(d.defect_id)) omitted.add(d.defect_id);
  next.omitted_unresolved_critical_ids = [...omitted].sort();
  if (next.awaiting_post_reset_accounting && next.omitted_unresolved_critical_ids.length === 0) next.awaiting_post_reset_accounting = false;
  next.progress.rounds_observed += 1; next.progress.total_findings_seen += substantive; next.last_round_number = round.round_number; next.last_tree_sha = treeSha ?? next.last_tree_sha;
  return next;
}
export function resetDefectProgress(state: DefectTrackingState, opts: { resetAtUtc?: string | null; pruneClosed?: boolean } = {}): DefectTrackingState {
  const next: DefectTrackingState = structuredClone(state), pinned = new Set<string>();
  next.progress = { rounds_observed: 0, total_findings_seen: 0, verified_closures: 0, new_defects: 0, reset_count: state.progress.reset_count + 1, last_reset_at_utc: opts.resetAtUtc ?? null };
  next.last_round_number = 0; next.last_tree_sha = null; next.awaiting_post_reset_accounting = true;
  for (const d of Object.values(next.defects)) if (d.lifecycle !== "verified_closed") { d.preserved_across_reset = true; for (let cur = d.caused_by_defect_id; cur && !pinned.has(cur); cur = getOwn(next.defects, cur)?.caused_by_defect_id ?? null) pinned.add(cur); }
  if (opts.pruneClosed) { for (const [id, d] of Object.entries(next.defects)) if (d.lifecycle === "verified_closed" && !pinned.has(id)) delete next.defects[id]; for (const [a, target] of Object.entries(next.aliases)) if (!target || !getOwn(next.defects, target)) delete next.aliases[a]; }
  return next;
}
export function summarizeDefectTracking(state: DefectTrackingState): DefectIdentitySummary {
  const recs = Object.values(state.defects).sort((a, b) => (a.defect_id < b.defect_id ? -1 : a.defect_id > b.defect_id ? 1 : 0)), open = recs.filter((d) => d.lifecycle !== "verified_closed"), cascades = new Map<string, RegressionCascade>();
  for (const d of recs) {
    if (!d.is_regression) continue;
    const root = d.cascade_root_id ?? d.defect_id, entry = cascades.get(root) ?? { root_defect_id: root, chain_ids: [root], open_ids: [], depth: 0 }, pathIds: string[] = [];
    const rootRec = getOwn(state.defects, root); if (rootRec && rootRec.lifecycle !== "verified_closed") pushUnique(entry.open_ids, root);
    for (let cur: string | null = d.defect_id, guard = new Set<string>(); cur && !guard.has(cur); cur = getOwn(state.defects, cur)?.caused_by_defect_id ?? null) { guard.add(cur); pathIds.unshift(cur); }
    for (const cid of pathIds) pushUnique(entry.chain_ids, cid);
    if (d.lifecycle !== "verified_closed") pushUnique(entry.open_ids, d.defect_id);
    entry.depth = Math.max(entry.depth, d.cascade_depth); cascades.set(root, entry);
  }
  return { total_defects: recs.length, open_ids: open.map((d) => d.defect_id), never_resolved_ids: open.filter((d) => d.lifecycle === "never_resolved").map((d) => d.defect_id), reopened_ids: open.filter((d) => d.lifecycle === "reopened").map((d) => d.defect_id), verified_closed_ids: recs.filter((d) => d.lifecycle === "verified_closed").map((d) => d.defect_id), unresolved_critical_ids: open.filter((d) => d.severity === "critical").map((d) => d.defect_id), omitted_unresolved_critical_ids: [...state.omitted_unresolved_critical_ids], open_regression_ids: open.filter((d) => d.is_regression).map((d) => d.defect_id), regression_cascades: [...cascades.values()].sort((a, b) => (a.root_defect_id < b.root_defect_id ? -1 : a.root_defect_id > b.root_defect_id ? 1 : 0)), preserved_across_reset_ids: open.filter((d) => d.preserved_across_reset).map((d) => d.defect_id) };
}
export function evaluateDefectIdentityGate(rounds: ReadonlyArray<{ pass: number; head: string; tree: string; bindingState?: string | null; startWtree?: string | null; readOnly?: boolean; findings: Array<Record<string, unknown>> }>, opts?: DefectIdentityGateOptions): DefectIdentityEvaluation {
  const env = opts?.env ?? process.env, policy = resolveDefectIdentityGatePolicy(env, opts?.nowMs);
  let state = opts?.priorState ?? createDefectTrackingState();
  for (const r of rounds) if (!r.readOnly) state = applyReviewRound(state, { round_number: r.pass, branch: opts?.branch, head_sha: r.head, tree_sha: r.bindingState === "changed" && r.startWtree ? r.startWtree : r.tree, file_renames: opts?.fileRenamesByPass?.[r.pass], findings: r.findings });
  const summary = summarizeDefectTracking(state), blocked = policy.liveGating && summary.omitted_unresolved_critical_ids.length > 0;
  const evaluation: DefectIdentityEvaluation = { policy, state, summary, blocked, reason: blocked ? "defect_identity_unresolved_critical_dropped" : null };
  try { opts?.onShadow?.(evaluation); } catch {}
  const shadowPath = opts?.shadowLogPath || normStr(env[DEFECT_IDENTITY_SHADOW_LOG_ENV]);
  if (shadowPath) { try { let st; try { st = lstatSync(shadowPath); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e; } if (!st || st.isFile()) { const fd = openSync(shadowPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0), 0o600); try { writeSync(fd, JSON.stringify({ schema_version: 1, mode: policy.mode, source: policy.source, blocked, reason: evaluation.reason, summary, progress: state.progress }) + "\n", undefined, "utf8"); } finally { closeSync(fd); } } } catch {} }
  return evaluation;
}
