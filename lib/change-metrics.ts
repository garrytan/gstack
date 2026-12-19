/** Read-only linked-objective change metrics: exact canonicalRemote identity, fail-closed lineage, observational shadow reads. */
import * as fs from 'node:fs';
import { isIPv6 } from 'node:net';
import * as path from 'node:path';
import { branchKey, type Env } from './approval-record';
import { canonicalRemote } from './remote-identity';
import { isSafePathUnderProjects, parseIsoUtcMsStrict } from './review-convergence-approvals';
import { round6 } from './review-convergence-types';
import { mergeActiveIntervalsMs } from './review-stop-policy';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';
export interface RawAttemptInput { repo: string; pr_number: number; branch: string; state: 'open' | 'merged' | 'closed'; created_at_utc: string; closed_or_merged_at_utc?: string | null; reverted_at_utc?: string | null; t_intent_or_first_edit_utc?: string | null; objective_id?: string | null; predecessor_pr?: number | null; predecessor_branch?: string | null; review_rounds?: number | null; cost_usd?: number | null; active_intervals?: Array<{ start_utc: string; end_utc: string }> | null; mechanical_wait_intervals?: Array<{ start_utc: string; end_utc: string }> | null; }
export interface ChangeObjectiveRecord { objective_id: string; repo: string; pr_chain: number[]; branches: string[]; outcome: 'merged' | 'abandoned' | 'open_right_censored'; t_intent_or_first_edit_utc: string | null; created_at_utc: string; closed_or_merged_at_utc: string | null; merged_at_utc: string | null; reverted_at_utc: string | null; total_elapsed_s: number; active_execution_union_s: number | null; measured_mechanical_wait_s: number | null; unexplained_gap_s: number | null; observation_status: 'complete' | 'incomplete'; review_rounds: number | null; cost_usd: number | null; shadow_rows_read: number; }
export interface ChangeMetricsSummary { total_objectives: number; merged_count: number; abandoned_count: number; open_right_censored_count: number; abandonment_rate: number | null; completion_probability: { merged: number | null; abandoned: number | null; open_right_censored: number | null }; merged_elapsed_s: { p50_s: number | null; p90_s: number | null; competing_risk_median_s: number | null }; per_objective_cost_usd: { observed_count: number; total_usd: number | null; mean_usd: number | null; p50_usd: number | null; p90_usd: number | null }; }
export interface ChangeMetricsReport { schema_version: 1; repo: string; observed_at_utc: string; objectives: ChangeObjectiveRecord[]; summary: ChangeMetricsSummary }
export type ChangeMetricsResult = { ok: true; report: ChangeMetricsReport } | { ok: false; error: string };
type ReadRes = { s: 'ok'; text: string; dev: number; ino: number } | { s: 'absent' } | { s: 'unsafe'; err: string };
type ShadowRow = { recMs: number; br: string; rounds: number | null; pred: boolean }; type ShadowCache = Map<string, { unsafe: boolean; prs: Set<unknown>; minByBr: Map<string, number>; byPr: Map<number, ShadowRow[]> }>;
const MAX_BYTES = 4 * 1024 * 1024, MAX_DATE_MS = 8.64e15, SLUG_RE = /^[A-Za-z0-9._-]+$/, DNS_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const ALLOWED_KEYS = new Set(['repo', 'pr_number', 'branch', 'state', 'created_at_utc', 'closed_or_merged_at_utc', 'reverted_at_utc', 't_intent_or_first_edit_utc', 'objective_id', 'predecessor_pr', 'predecessor_branch', 'active_intervals', 'mechanical_wait_intervals', 'review_rounds', 'cost_usd']);
const GIT_POISON = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_SUPER_PREFIX']);
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v)), isInt = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim() === v && !/[\r\n\0]/.test(v), isUsd = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v * 1e6) && v >= 0;
const validHost = (h: string) => h.startsWith('[') ? (h.endsWith(']') && h.length <= 47 && isIPv6(h.slice(1, -1))) : (h.length > 0 && h.length <= 253 && DNS_RE.test(h)), toSec = (ms: number) => (Math.round(ms) / 1000) || 0, fail = (error: string): ChangeMetricsResult => ({ ok: false, error });
const clip = (ivs: Array<[number, number]>, lo: number, hi: number) => ivs.map(([s, e]): [number, number] => [Math.max(s, lo), Math.min(e, hi)]).filter(([s, e]) => e > s), pct = (vals: number[], p: number): number | null => !vals.length ? null : (round6([...vals].sort((a, b) => a - b)[Math.max(0, Math.min(vals.length - 1, Math.ceil((p / 100) * vals.length) - 1))]!) || 0);
const parseIso = (v: unknown): number | null => { const ms = parseIsoUtcMsStrict(v), m = ms !== null ? String(v).trim().match(/^(\d{4})-(\d{2})-(\d{2})T/) : null, d = m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)) : null; return d && d.getUTCFullYear() === +m![1]! && d.getUTCMonth() === +m![2]! - 1 && d.getUTCDate() === +m![3]! ? ms : null; };
function readBounded(abs: string, max: number, noFollow: boolean): ReadRes {
  let fd = -1; try { fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0));
    const st = fs.fstatSync(fd); if (!st.isFile() || st.size > max) return { s: 'unsafe', err: 'must be a regular file <= 4MiB' };
    const buf = Buffer.allocUnsafe(max + 1); let off = 0; while (off < buf.length) { const n = fs.readSync(fd, buf, off, buf.length - off, null); if (n <= 0) break; off += n; }
    return off > max ? { s: 'unsafe', err: 'must be a regular file <= 4MiB' } : { s: 'ok', text: buf.subarray(0, off).toString('utf8'), dev: st.dev, ino: st.ino };
  } catch (e) { return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { s: 'absent' } : { s: 'unsafe', err: (e as Error)?.message ?? String(e) }; } finally { if (fd >= 0) try { fs.closeSync(fd); } catch {} }
}
const readSafe = (root: string, abs: string, max: number): ReadRes => !isSafePathUnderProjects(root, abs) ? { s: 'unsafe', err: 'unsafe_path' } : readBounded(abs, max, true);
export function canonicalRepoIdentity(raw: string): string | null {
  const s = typeof raw === 'string' ? raw.trim() : ''; if (!s || /^([A-Za-z]:|[\/.])/.test(s) || /[\x00-\x1f\x7f\s?#\\]/.test(s)) return null;
  let bareIpv6 = false; if (s.includes('[') || s.includes(']')) {
    const schemeEnd = s.indexOf('://'), authStart = schemeEnd >= 0 ? schemeEnd + 3 : 0, slash = s.indexOf('/', authStart); if (slash < 0 || (schemeEnd < 0 && s[0] !== '[')) return null;
    const auth = s.slice(authStart, slash), hp = auth.slice(auth.lastIndexOf('@') + 1), rb = hp.indexOf(']'); if (hp[0] !== '[' || rb < 2 || rb > 46 || !isIPv6(hp.slice(1, rb))) return null;
    const tail = hp.slice(rb + 1); if (tail && (schemeEnd < 0 || !/^:\d{1,5}$/.test(tail))) return null; bareIpv6 = schemeEnd < 0;
  }
  const barePath = !bareIpv6 && !s.includes(':') && !s.includes('@'); let id = bareIpv6 ? canonicalRemote(`https://${s}`) : canonicalRemote(s);
  if (!id.hosted && barePath) { let end = s.length; while (end > 0 && s.charCodeAt(end - 1) === 47) end--; const p = s.slice(0, end).split('/'); if (p.length >= 3 && p.every(Boolean) && validHost(p[0]!)) id = canonicalRemote(`https://${s}`); }
  const host = id.canonical.split('/')[0] ?? ''; return id.hosted && validHost(host) && id.segments.length >= 2 && !id.segments.some((x) => x === '.' || x === '..') && canonicalRemote(`https://${id.canonical}`).canonical === id.canonical ? id.canonical : null;
}
function gitOriginUrl(cwd: string, env: Env): string | null {
  const clean: Env = {}; for (const [k, v] of Object.entries(env)) { const u = k.toUpperCase(); if (!GIT_POISON.has(u) && !u.startsWith('GIT_CONFIG')) clean[k] = v; }
  Object.assign(clean, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
  const r = spawnSync('git', ['-C', cwd, 'config', '--get-all', 'remote.origin.url'], { encoding: 'utf8', timeout: 10_000, env: clean });
  return r.status === 0 ? (r.stdout ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null : null;
}
function findShadowDir(root: string, repo: string): { slug: string; dir: string } | null {
  const pDir = path.join(root, 'projects'), exp = `remote:${repo}`; let dirs: string[]; try { const st = fs.lstatSync(pDir); if (!st.isDirectory() || st.isSymbolicLink()) return null; dirs = fs.readdirSync(pDir); } catch { return null; }
  const hit = dirs.filter((n) => { if (n === '.' || n === '..' || !SLUG_RE.test(n)) return false; const r = readSafe(root, path.join(pDir, n, '.repo-identity'), 4096); return r.s === 'ok' && r.text.split('\n')[0]?.trim() === exp; });
  return hit.length === 1 ? { slug: hit[0]!, dir: path.join(pDir, hit[0]!, 'convergence-shadow') } : null;
}
function loadBranchShadow(root: string, loc: { slug: string; dir: string }, repo: string, nowMs: number, key: string, cache: ShadowCache) {
  const hit = cache.get(key); if (hit) return hit;
  const p0 = path.join(loc.dir, `${key}.jsonl`), p1 = path.join(loc.dir, `${key}.jsonl.1`);
  for (let tries = 0; tries < 2; tries++) {
    const r0 = readSafe(root, p0, MAX_BYTES), r1 = readSafe(root, p1, MAX_BYTES); if (r0.s === 'unsafe' || r1.s === 'unsafe') break;
    let rot = r0.s === 'ok' && r1.s === 'ok' && r0.dev === r1.dev && r0.ino === r1.ino && r0.ino !== 0;
    if (!rot) try { const st = fs.lstatSync(p0); rot = r0.s === 'absent' || (r0.s === 'ok' && (st.isSymbolicLink() || st.dev !== r0.dev || st.ino !== r0.ino)); } catch (e) { rot = (e as NodeJS.ErrnoException)?.code !== 'ENOENT' || r0.s === 'ok'; }
    if (rot) continue; const prs = new Set<unknown>(), minByBr = new Map<string, number>(), byPr = new Map<number, ShadowRow[]>();
    for (const r of [r1, r0]) if (r.s === 'ok') for (const line of r.text.split('\n')) {
      if (!line.trim()) continue; let j: unknown; try { j = JSON.parse(line); } catch { continue; }
      if (!isObj(j) || !isObj(j.lineage)) continue; const lin = j.lineage, recMs = parseIso(j.recorded_at_utc);
      if (typeof lin.repo !== 'string' || !(lin.repo.includes('/') ? canonicalRepoIdentity(lin.repo) === repo : lin.repo === loc.slug) || recMs === null || recMs > nowMs) continue;
      if (lin.pr_number != null) prs.add(lin.pr_number); if (typeof lin.branch === 'string') minByBr.set(lin.branch, Math.min(minByBr.get(lin.branch) ?? Infinity, recMs));
      if (isInt(lin.pr_number, 1) && typeof lin.branch === 'string') { const rounds = isInt(j.completed_rounds, 0) ? j.completed_rounds : isInt(j.round_index, 0) ? j.round_index : null, pred = (typeof lin.predecessor_count === 'number' && lin.predecessor_count > 0) || lin.supersedes_pr != null, list = byPr.get(lin.pr_number); const e: ShadowRow = { recMs, br: lin.branch, rounds, pred }; if (list) list.push(e); else byPr.set(lin.pr_number, [e]); }
    }
    const out = { unsafe: false, prs, minByBr, byPr }; cache.set(key, out); return out;
  }
  const bad = { unsafe: true, prs: new Set(), minByBr: new Map(), byPr: new Map() }; cache.set(key, bad); return bad;
}
function readShadow(root: string, loc: { slug: string; dir: string } | null, repo: string, pr: number, branch: string, uniqueBr: boolean, minMs: number | null, closeMs: number | null, nowMs: number, cache: ShadowCache) {
  if (!loc) return { rounds: null as number | null, rowsRead: 0 }; const loaded = loadBranchShadow(root, loc, repo, nowMs, branchKey(branch), cache); if (loaded.unsafe) return { rounds: null as number | null, rowsRead: 0 };
  let rounds: number | null = null, rowsRead = 0, roundsBad = !uniqueBr || loaded.prs.size > (loaded.prs.has(pr) ? 1 : 0) || (minMs !== null && (loaded.minByBr.get(branch) ?? Infinity) < minMs);
  for (const e of loaded.byPr.get(pr) ?? []) { if (e.br !== branch || (closeMs !== null && e.recMs > closeMs)) continue; rowsRead += 1; if (e.pred) roundsBad = true; else if (e.rounds !== null) rounds = rounds === null ? e.rounds : Math.max(rounds, e.rounds); }
  return { rounds: roundsBad ? null : rounds, rowsRead };
}
function parseIntervals(raw: unknown, nowMs: number): Array<[number, number]> | null | 'invalid' {
  if (raw == null) return null; if (!Array.isArray(raw)) return 'invalid'; const out: Array<[number, number]> = []; for (const it of raw) { if (!isObj(it) || Object.keys(it).some((k) => k !== 'start_utc' && k !== 'end_utc')) return 'invalid'; const s = parseIso(it.start_utc), e = parseIso(it.end_utc); if (s === null || e === null || e < s || e > nowMs) return 'invalid'; out.push([s, e]); } return out;
}
function summarize(objs: readonly ChangeObjectiveRecord[]): ChangeMetricsSummary {
  const n = objs.length, sorted = [...objs].sort((a, b) => a.total_elapsed_s - b.total_elapsed_s), merged = objs.filter((o) => o.outcome === 'merged'), abandoned = objs.filter((o) => o.outcome === 'abandoned'), resolved = merged.length + abandoned.length;
  let surv = 1, cifM = 0, cifA = 0, crMed: number | null = null;
  for (let i = 0; i < n; ) {
    const t = sorted[i]!.total_elapsed_s, atRisk = n - i; let dm = 0, da = 0, j = i;
    while (j < n && sorted[j]!.total_elapsed_s === t) { if (sorted[j]!.outcome === 'merged') dm += 1; else if (sorted[j]!.outcome === 'abandoned') da += 1; j += 1; }
    if (dm + da > 0) { cifM += surv * (dm / atRisk); cifA += surv * (da / atRisk); if (crMed === null && cifM >= 0.5 - 1e-12) crMed = t; surv *= 1 - (dm + da) / atRisk; } i = j;
  }
  const costs = objs.map((o) => o.cost_usd).filter((c): c is number => c !== null), cSum = costs.reduce((a, b) => a + b, 0), mTimes = merged.map((o) => o.total_elapsed_s);
  return { total_objectives: n, merged_count: merged.length, abandoned_count: abandoned.length, open_right_censored_count: n - resolved, abandonment_rate: resolved ? round6(abandoned.length / resolved) : null, completion_probability: n ? { merged: round6(cifM), abandoned: round6(cifA), open_right_censored: round6(Math.max(0, 1 - cifM - cifA)) } : { merged: null, abandoned: null, open_right_censored: null }, merged_elapsed_s: { p50_s: pct(mTimes, 50), p90_s: pct(mTimes, 90), competing_risk_median_s: crMed }, per_objective_cost_usd: costs.length ? { observed_count: costs.length, total_usd: round6(cSum) || 0, mean_usd: round6(cSum / costs.length) || 0, p50_usd: pct(costs, 50), p90_usd: pct(costs, 90) } : { observed_count: 0, total_usd: null, mean_usd: null, p50_usd: null, p90_usd: null } };
}
export function computeChangeMetrics(rawInput: unknown, opts: { cwd?: string; env?: Env; repo?: string; nowMs?: number } = {}): ChangeMetricsResult {
  const env = opts.env ?? process.env, nowMs = opts.nowMs ?? Date.now(), validNow = Number.isFinite(nowMs) && Math.abs(nowMs) <= MAX_DATE_MS;
  const rawArr = Array.isArray(rawInput) ? rawInput : (isObj(rawInput) && Object.keys(rawInput).length === 1 && Array.isArray(rawInput.attempts) ? rawInput.attempts : null);
  const repo = rawArr && validNow ? canonicalRepoIdentity(opts.repo ?? (opts.cwd ? gitOriginUrl(opts.cwd, env) ?? '' : '')) : null;
  if (!validNow || !rawArr || !repo) return fail(!rawArr ? 'invalid_input: expected raw attempt array' : !validNow ? 'invalid_observation_time' : 'missing_or_invalid_canonical_repo');
  type Parsed = { raw: RawAttemptInput; createdMs: number; closeMs: number | null; revertMs: number | null; intentMs: number | null; active: Array<[number, number]> | null; wait: Array<[number, number]> | null };
  const attempts: Parsed[] = [], byPr = new Map<number, Parsed>(), byBranch = new Map<string, Parsed[]>(), parentOf = new Map<number, number>(), childOf = new Map<number, number>();
  for (let i = 0; i < rawArr.length; i++) {
    const a = rawArr[i]; if (!isObj(a) || Object.keys(a).some((k) => !ALLOWED_KEYS.has(k))) return fail(`invalid_or_prebuilt_attempt[${i}]`);
    const aRepo = typeof a.repo === 'string' ? canonicalRepoIdentity(a.repo) : null; if (!aRepo || aRepo !== repo) return fail(aRepo ? `repo_mismatch[${i}]: ${aRepo} != ${repo}` : `invalid_canonical_repo[${i}]`);
    if (!isInt(a.pr_number, 1) || !isStr(a.branch) || (a.state !== 'open' && a.state !== 'merged' && a.state !== 'closed') || byPr.has(a.pr_number)) return fail(`invalid_or_duplicate_attempt[${i}]`);
    const createdMs = parseIso(a.created_at_utc), closeMs = a.closed_or_merged_at_utc != null ? parseIso(a.closed_or_merged_at_utc) : null, revertMs = a.reverted_at_utc != null ? parseIso(a.reverted_at_utc) : null, intentMs = a.t_intent_or_first_edit_utc != null ? parseIso(a.t_intent_or_first_edit_utc) : null;
    if (createdMs === null || createdMs > nowMs || (a.state === 'open' ? a.closed_or_merged_at_utc != null : (closeMs === null || closeMs < createdMs || closeMs > nowMs))) return fail(`invalid_timestamps: #${a.pr_number}`);
    if (a.reverted_at_utc != null && (a.state !== 'merged' || revertMs === null || closeMs === null || revertMs < closeMs || revertMs > nowMs)) return fail(`invalid_reverted_at: #${a.pr_number}`);
    if ((a.t_intent_or_first_edit_utc != null && (intentMs === null || intentMs > nowMs)) || (a.predecessor_pr != null && !isInt(a.predecessor_pr, 1)) || (a.predecessor_branch != null && !isStr(a.predecessor_branch)) || (a.objective_id != null && !isStr(a.objective_id)) || (a.review_rounds != null && !isInt(a.review_rounds, 0)) || (a.cost_usd != null && !isUsd(a.cost_usd))) return fail(`invalid_optional_field: #${a.pr_number}`);
    const active = parseIntervals(a.active_intervals, nowMs), wait = parseIntervals(a.mechanical_wait_intervals, nowMs); if (active === 'invalid' || wait === 'invalid') return fail(`invalid_intervals: #${a.pr_number}`);
    const p: Parsed = { raw: a as unknown as RawAttemptInput, createdMs, closeMs, revertMs, intentMs, active, wait }; attempts.push(p); byPr.set(a.pr_number, p); const list = byBranch.get(a.branch); if (list) list.push(p); else byBranch.set(a.branch, [p]);
  }
  for (const a of attempts) {
    const { pr_number: pr, predecessor_pr: pPr, predecessor_branch: pBr } = a.raw, p = pPr != null ? byPr.get(pPr) : (pBr != null && (byBranch.get(pBr)?.length ?? 0) === 1 ? byBranch.get(pBr)![0] : undefined);
    if ((pPr != null && !p) || (pPr != null && pBr != null && (p!.raw.branch !== pBr || (byBranch.get(pBr)?.length ?? 0) > 1))) return fail(`invalid_predecessor: #${pr}`);
    if (pPr == null && pBr != null && !p) return fail((byBranch.get(pBr)?.length ?? 0) > 1 ? `reused_predecessor_branch: ${pBr}` : `missing_predecessor_branch: ${pBr}`);
    if (p) { if (p.raw.pr_number === pr || childOf.has(p.raw.pr_number)) return fail(p.raw.pr_number === pr ? `cycle_detected: #${pr}` : `multi_frontier_branching: #${p.raw.pr_number}`); parentOf.set(pr, p.raw.pr_number); childOf.set(p.raw.pr_number, pr); }
  }
  const visited = new Set<number>(), root = resolveStateRoot(env), shadowLoc = findShadowDir(root, repo), shadowCache: ShadowCache = new Map(), seenObj = new Set<string>(), objectives: ChangeObjectiveRecord[] = []; let totalCost = 0;
  for (const start of attempts.filter((a) => !parentOf.has(a.raw.pr_number)).sort((x, y) => x.raw.pr_number - y.raw.pr_number)) {
    const chain: Parsed[] = []; for (let cur: Parsed | undefined = start; cur; cur = childOf.has(cur.raw.pr_number) ? byPr.get(childOf.get(cur.raw.pr_number)!) : undefined) { if (visited.has(cur.raw.pr_number)) return fail('cycle_detected'); visited.add(cur.raw.pr_number); chain.push(cur); }
    const ids = [...new Set(chain.map((a) => a.raw.objective_id).filter((x): x is string => typeof x === 'string'))], objId = ids[0] ?? `${repo}#${chain[0]!.raw.pr_number}`;
    if (ids.length > 1 || seenObj.has(objId)) return fail(ids.length > 1 ? `conflicting_objective_id: #${chain[0]!.raw.pr_number}` : `multi_frontier_objective: ${objId}`);
    seenObj.add(objId);
    const term = chain[chain.length - 1]!, endMs = term.raw.state === 'open' ? nowMs : (term.revertMs ?? term.closeMs!), intents = chain.map((a) => a.intentMs).filter((x): x is number => x !== null), intentMs = intents.length ? Math.min(...intents) : null, createdMs = Math.min(...chain.map((a) => a.createdMs)), startMs = intentMs !== null ? Math.min(intentMs, createdMs) : createdMs;
    if (startMs > endMs || chain.some((a) => a.createdMs > endMs || (a.intentMs !== null && a.intentMs > endMs)) || chain.slice(0, -1).some((a) => !(a.raw.state === 'closed' || (a.raw.state === 'merged' && a.revertMs !== null)) || a.closeMs! > endMs || (a.revertMs !== null && a.revertMs > endMs))) return fail(`invalid_timestamp_or_predecessor_state: ${objId}`);
    const shadows = chain.map((a) => readShadow(root, shadowLoc, repo, a.raw.pr_number, a.raw.branch, (byBranch.get(a.raw.branch)?.length ?? 0) === 1, a.intentMs !== null ? Math.min(a.intentMs, a.createdMs) : null, a.closeMs, nowMs, shadowCache)), hasActive = chain.every((a) => a.active !== null), hasWait = chain.every((a) => a.wait !== null), totalMs = endMs - startMs;
    const allAct = hasActive ? clip(chain.flatMap((a) => a.active!), startMs, endMs) : [], allWait = hasWait ? clip(chain.flatMap((a) => a.wait!), startMs, endMs) : [], actMs = hasActive ? mergeActiveIntervalsMs(allAct) : null, bothMs = hasActive && hasWait ? mergeActiveIntervalsMs([...allAct, ...allWait]) : null;
    const hasExplicitRounds = chain.every((a) => a.raw.review_rounds != null), explicitRounds = hasExplicitRounds ? chain.reduce((x, a) => x + a.raw.review_rounds!, 0) : null, hasExplicitCost = chain.every((a) => a.raw.cost_usd != null), explicitCost = hasExplicitCost ? chain.reduce((x, a) => x + a.raw.cost_usd!, 0) : null;
    if ((explicitRounds !== null && !Number.isSafeInteger(explicitRounds)) || (explicitCost !== null && !Number.isFinite(explicitCost * 1e6))) return fail(`numeric_overflow: ${objId}`);
    const costUsd = explicitCost !== null ? (round6(explicitCost) || 0) : null, closeIso = term.closeMs !== null ? new Date(term.closeMs).toISOString() : null;
    if (costUsd !== null) totalCost += costUsd;
    objectives.push({ objective_id: objId, repo, pr_chain: chain.map((a) => a.raw.pr_number), branches: chain.map((a) => a.raw.branch), outcome: term.raw.state === 'open' ? 'open_right_censored' : (term.raw.state === 'merged' && term.revertMs === null ? 'merged' : 'abandoned'), t_intent_or_first_edit_utc: intentMs !== null ? new Date(intentMs).toISOString() : null, created_at_utc: new Date(createdMs).toISOString(), closed_or_merged_at_utc: closeIso, merged_at_utc: term.raw.state === 'merged' ? closeIso : null, reverted_at_utc: term.revertMs !== null ? new Date(term.revertMs).toISOString() : null, total_elapsed_s: toSec(totalMs), active_execution_union_s: actMs !== null ? toSec(actMs) : null, measured_mechanical_wait_s: bothMs !== null && actMs !== null ? toSec(bothMs - actMs) : null, unexplained_gap_s: bothMs !== null ? toSec(totalMs - bothMs) : null, observation_status: hasActive && hasWait ? 'complete' : 'incomplete', review_rounds: explicitRounds !== null ? explicitRounds : (chain.length === 1 ? shadows[0]!.rounds : null), cost_usd: costUsd, shadow_rows_read: shadows.reduce((x, s) => x + s.rowsRead, 0) });
  }
  return visited.size !== attempts.length ? fail('cycle_detected') : !Number.isFinite(totalCost * 1e6) ? fail('cost_overflow') : { ok: true, report: { schema_version: 1, repo, observed_at_utc: new Date(nowMs).toISOString(), objectives, summary: summarize(objectives) } };
}
export function computeChangeMetricsFromFile(cwd: string, env: Env, opts: { inputPath: string; repo?: string; nowMs?: number }): ChangeMetricsResult {
  const r = readBounded(path.resolve(cwd, opts.inputPath), MAX_BYTES, false); if (r.s !== 'ok') return fail(`invalid_input_file: ${r.s === 'absent' ? 'file not found' : r.err}`);
  try { return computeChangeMetrics(JSON.parse(r.text), { cwd, env, repo: opts.repo, nowMs: opts.nowMs }); } catch (e) { return fail(`invalid_input_file: ${(e as Error)?.message ?? String(e)}`); }
}
export const formatChangeMetricsLine = (r: ChangeMetricsReport): string => `CHANGE_METRICS: repo=${r.repo} objectives=${r.summary.total_objectives} merged=${r.summary.merged_count} abandoned=${r.summary.abandoned_count} open=${r.summary.open_right_censored_count} p50_s=${r.summary.merged_elapsed_s.p50_s ?? 'null'} p90_s=${r.summary.merged_elapsed_s.p90_s ?? 'null'} cr_median_s=${r.summary.merged_elapsed_s.competing_risk_median_s ?? 'null'} abandon_rate=${r.summary.abandonment_rate ?? 'null'}`;
