/**
 * autoplan-prior-art-cli — operational CLI and Markdown plan inspection for
 * prior-art grounding (`bin/gstack-autoplan prior-art ...` and
 * automatic enforcement inside `lib/autoplan-run.ts` / `lib/autoplan-revise.ts`).
 *
 * Persists dual-ceiling research budget state to `<out>/prior-art.json` (and
 * mirrors summaries into active `<out>/run.json` runs) and parses real
 * `## Prior art & build-vs-reuse` Markdown sections inside `## Implementation plan`
 * to mechanically run `validateVerificationRecords` and `validateAttributionTable`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { extractImplementationPlan, sectionHeadings } from '../bin/gstack-autoplan-snapshot';
import { extractOriginalGoal, isOffline, nextFence, planCrossfire, type AmbitionLevel, type CrossfirePlan } from './autoplan-crossfire';
import { captureDraft } from './autoplan-draft';
import { scaffold, wrapBare } from './autoplan-plan-text';
import {
  DECISION_ORIGINS,
  PRIOR_ART_CEILINGS,
  PriorArtBudgetTracker,
  classifyPriorArtNeed,
  escalatePriorArtPlan,
  formatPriorArtLine,
  validateAttributionTable,
  validateVerificationRecords,
  type AttributionRow,
  type PriorArtBudgetSnapshot,
  type PriorArtBudgetSummary,
  type PriorArtCheckSummary,
  type PriorArtPlan,
  type PriorArtTier,
  type ResearchCallKind,
  type VerificationRecord,
} from './autoplan-prior-art';
import { detectScope, extractHeading, type Scope } from './autoplan-prompts';
import { FILES, RunError, readState, writeState, type RunState } from './autoplan-state';
import { EXIT } from './headless-artifacts';
import { resultLine } from './result-codes';

const PRIOR_ART_FILE = 'prior-art.json';
const TERMINAL_STATUSES = new Set<RunState['status']>(['complete', 'reviewed', 'gate_pending', 'amend_pending', 'incomplete', 'refused', 'interrupted']);
const VALID_TIERS = new Set<PriorArtTier>(['skip', 'standard', 'deep']);
const PRIOR_ART_SUB_RE = /^(?:q[1-5]\b|prior[\s-]+art\b|build[\s-]+vs[\s-]+reuse\b|reuse\b|candidates?\b|live[\s-]+verification\b|verification\b|live[\s-]+status\b|contrary\b|attribution\b|decision[\s-]+attribution\b|decision[\s-]+shifts?\b|stop[\s-]+rule\b|budget\b|sources?\b|licen[cs]es?\b|local[\s-]+reuse\b)/i;
const ESCAPED_PIPE = '\u0000PIPE\u0000';

function normHeadingTitle(raw: string): string {
  return raw.replace(/[ \t]+#+[ \t]*$/, '').trim().replace(/^[`*_~]+|[`*_~]+$/g, '').trim();
}

function extractUrl(raw: string): string | undefined {
  const s = stripCell(raw);
  if (!s) return undefined;
  const md = /^\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/i.exec(s);
  if (md) return md[1];
  const auto = /^<(https?:\/\/[^\s>]+)>$/i.exec(s);
  if (auto) return auto[1];
  const bare = /^(https?:\/\/\S+)$/i.exec(s);
  return bare ? bare[1] : undefined;
}

function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

interface GfmTable { headers: string[]; rows: string[][] }

function stripCell(raw: string): string {
  return raw.trim().replace(/^[`*_~]+|[`*_~]+$/g, '').trim();
}

function splitRow(line: string): string[] {
  const safe = line.replace(/\\\|/g, ESCAPED_PIPE);
  const trimmed = safe.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(c => c.replaceAll(ESCAPED_PIPE, '|').trim());
}

/**
 * Extract `## Prior art...` or `### Prior art...` strictly from inside the reviewed
 * implementation plan (never before `## Implementation plan`, never inside `## Review record`,
 * and never inside Markdown code fences).
 */
function extractPriorArtSection(planText: string): string | undefined {
  let scopeText = planText;
  const heads = sectionHeadings(planText);
  if (heads.length > 0) {
    const sc = scaffold(planText);
    try { scopeText = extractImplementationPlan(sc.text ?? planText); }
    catch { return undefined; }
  }
  const lines = scopeText.split(/\r?\n/);
  const blocks: string[] = [];
  let fence: string | null = null;
  let activeLevel = 0;
  let buf: string[] = [];
  for (const line of lines) {
    const prev = fence; fence = nextFence(line, fence);
    if (!prev && !fence) {
      const h = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line);
      if (h) {
        const lvl = h[1]!.length, norm = normHeadingTitle(h[2]!);
        if (activeLevel > 0 && (lvl <= activeLevel || (activeLevel === 2 && lvl === 3 && !PRIOR_ART_SUB_RE.test(norm)))) {
          blocks.push(buf.join('\n'));
          buf = [];
          activeLevel = 0;
        }
        if (activeLevel === 0 && (lvl === 2 || lvl === 3) && /^prior[\s-]+art\b/i.test(norm)) {
          activeLevel = lvl;
          continue;
        }
      }
    }
    if (activeLevel > 0) buf.push(line);
  }
  if (activeLevel > 0) blocks.push(buf.join('\n'));
  return blocks.length ? blocks.join('\n\n') : undefined;
}

function parseGfmTables(markdown: string): GfmTable[] {
  const lines = markdown.split(/\r?\n/);
  const tables: GfmTable[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!;
    const prev = fence; fence = nextFence(line, fence);
    if (prev || fence) continue;
    if (!line.includes('|')) continue;
    const sep = lines[i + 1]!;
    if (!sep.includes('|') || !/^[ \t]*\|?[ \t:-]*-[ \t|:-]*$/.test(sep)) continue;
    const headers = splitRow(line).map(h => stripCell(h).toLowerCase());
    const rows: string[][] = [];
    let j = i + 2;
    while (j < lines.length) {
      const rowLine = lines[j]!;
      const rowPrev = fence; fence = nextFence(rowLine, fence);
      if (rowPrev || fence || !rowLine.includes('|')) { if (fence !== rowPrev) fence = rowPrev; break; }
      const cells = splitRow(rowLine);
      if (cells.some(c => c.length > 0)) rows.push(cells);
      j++;
    }
    if (headers.length >= 2 && rows.length > 0) tables.push({ headers, rows });
    i = j - 1;
  }
  return tables;
}

function parseKvFields(text: string): (VerificationRecord['apiFields'] & { kind?: string }) | undefined {
  const out: NonNullable<VerificationRecord['apiFields']> & { kind?: string } = {};
  let found = false;
  const pull = (keyRe: string): string | undefined => {
    const m = new RegExp(`\\b(?:${keyRe})=(?:"([^"]*)"|'([^']*)'|([^\\s,;)]+))`, 'i').exec(text);
    const val = (m?.[1] ?? m?.[2] ?? m?.[3])?.trim();
    return val ? val : undefined;
  };
  const state = pull('state');
  if (state) { out.state = state.toLowerCase(); found = true; }
  const merged = pull('merged');
  if (merged && /^(?:true|false)$/i.test(merged)) { out.merged = merged.toLowerCase() === 'true'; found = true; }
  const draft = pull('draft');
  if (draft && /^(?:true|false)$/i.test(draft)) { out.draft = draft.toLowerCase() === 'true'; found = true; }
  const closedAt = pull('closed_at');
  if (closedAt) { out.closed_at = closedAt.toLowerCase() === 'null' ? null : closedAt; found = true; }
  const defaultBranch = pull('default_branch');
  if (defaultBranch && defaultBranch.toLowerCase() !== 'null') { out.default_branch = defaultBranch; found = true; }
  const checkedBranch = pull('checked_branch');
  if (checkedBranch && checkedBranch.toLowerCase() !== 'null') { out.checked_branch = checkedBranch; found = true; }
  const spdx = pull('license\\.spdx_id|license_spdx_id|spdx');
  if (spdx && spdx.toLowerCase() !== 'null') { out.license_spdx_id = spdx; found = true; }
  const kind = pull('kind');
  if (kind && /^(?:pr|issue)$/i.test(kind)) { out.kind = kind.toLowerCase(); found = true; }
  return found ? out : undefined;
}

function normalizeClaimStatus(raw: string): VerificationRecord['claimStatus'] {
  const head = stripCell(raw).toLowerCase().split(/[(:\[]/, 1)[0]!.trim();
  const v = head.replace(/[\s-]+/g, '_').replace(/^_+|_+$/g, '');
  if (v === 'verified_live' || v === 'verified' || v.startsWith('verified_live_')) return 'verified_live';
  if (v === 'failed_fetch' || v === 'failed' || v.startsWith('failed_fetch_')) return 'failed_fetch';
  if (v === 'unmerged_proposal' || v === 'unmerged' || v.startsWith('unmerged_proposal_')) return 'unmerged_proposal';
  if (v === 'snippet_only' || v === 'snippet' || v.startsWith('snippet_only_')) return 'snippet_only';
  return 'unverified';
}

function normalizeSourceKind(raw: string): VerificationRecord['sourceKind'] {
  const head = stripCell(raw).toLowerCase().split(/[(:\[]/, 1)[0]!.trim();
  const v = head.replace(/[\s-]+/g, '_').replace(/^_+|_+$/g, '');
  if (v === 'pr_or_issue' || v === 'pr' || v === 'issue' || v === 'pull_request') return 'pr_or_issue';
  if (v === 'repo_license' || v === 'license') return 'repo_license';
  if (v === 'search_snippet' || v === 'snippet') return 'search_snippet';
  return 'spec_or_doc';
}

function cellClaimsVerifiedLive(cell: string): boolean {
  const clean = stripCell(cell);
  return /\bverified[\s_-]+live\b/i.test(clean) || normalizeClaimStatus(clean) === 'verified_live';
}

function parseVerificationTables(tables: readonly GfmTable[]): { records: VerificationRecord[]; unparsedLiveClaimTables: number } {
  const records: VerificationRecord[] = [];
  let unparsedLiveClaimTables = 0;
  for (const t of tables) {
    const idxStatus = t.headers.findIndex(h => h.includes('claim') || h === 'status');
    const idxKind = t.headers.findIndex(h => h.includes('kind') || h.includes('type'));
    const idxCand = t.headers.findIndex((h, i) => i !== idxKind && i !== idxStatus && (h.includes('candidate') || h.includes('source') || h.includes('item') || h.includes('repo')));
    if (idxStatus < 0 || idxKind < 0 || idxCand < 0) {
      const isAttribution = t.headers.some(h => h.includes('origin'));
      if (!isAttribution && t.rows.some(r => r.some(cellClaimsVerifiedLive))) unparsedLiveClaimTables += 1;
      continue;
    }
    const idxUrl = t.headers.findIndex((h, i) => i !== idxCand && i !== idxKind && i !== idxStatus && (h.includes('url') || h.includes('link')));
    const idxHttp = t.headers.findIndex((h, i) => i !== idxCand && i !== idxKind && i !== idxStatus && i !== idxUrl && h.includes('http'));
    const idxSpec = t.headers.findIndex((h, i) => i !== idxCand && i !== idxKind && i !== idxStatus && i !== idxUrl && i !== idxHttp && (h.includes('cited') || h.includes('as spec') || h === 'spec'));
    const idxApi = t.headers.findIndex((h, i) => i !== idxCand && i !== idxKind && i !== idxStatus && i !== idxUrl && i !== idxHttp && i !== idxSpec && (h.includes('api') || h.includes('field')));
    for (const r of t.rows) {
      const candidate = stripCell(r[idxCand] ?? '');
      if (!candidate) continue;
      const fetchedUrl = idxUrl >= 0 ? extractUrl(r[idxUrl] ?? '') : undefined;
      const httpRaw = idxHttp >= 0 ? stripCell(r[idxHttp] ?? '').toLowerCase() : '';
      const httpOk = !httpRaw || httpRaw === '-'
        ? undefined
        : /^(?:http(?:\/[\d.]+)?\s+)?2\d\d(?:\b|$)|^(?:ok|true|yes)$/.test(httpRaw)
          ? true
          : /^(?:http(?:\/[\d.]+)?\s+)?[45]\d\d(?:\b|$)|^(?:fail|failed|false|no|timeout|error)\b/.test(httpRaw)
            ? false
            : undefined;
      const specRaw = idxSpec >= 0 ? stripCell(r[idxSpec] ?? '').toLowerCase() : '';
      const citedAsSpec = specRaw ? /^(?:yes|true|spec)\b/.test(specRaw) : undefined;
      const apiFields = idxApi >= 0 ? parseKvFields((r[idxApi] ?? '').replace(/`/g, '')) : undefined;
      records.push({
        candidate,
        sourceKind: normalizeSourceKind(r[idxKind] ?? ''),
        claimStatus: normalizeClaimStatus(r[idxStatus] ?? ''),
        ...(fetchedUrl ? { fetchedUrl } : {}),
        ...(httpOk !== undefined ? { httpOk } : {}),
        ...(citedAsSpec !== undefined ? { citedAsSpec } : {}),
        ...(apiFields ? { apiFields } : {}),
      });
    }
  }
  return { records, unparsedLiveClaimTables };
}

function parseAttributionTables(tables: readonly GfmTable[]): AttributionRow[] {
  const out: AttributionRow[] = [];
  for (const t of tables) {
    const idxOrigin = t.headers.findIndex(h => h.includes('origin'));
    const idxDec = t.headers.findIndex((h, i) => i !== idxOrigin && (h.includes('decision') || h.includes('what changed') || h.includes('change') || h === 'item'));
    if (idxDec < 0 || idxOrigin < 0) continue;
    const idxChanged = t.headers.findIndex((h, i) => i !== idxDec && i !== idxOrigin && (h === 'changed' || h === 'shifted' || h === 'shift' || h === 'status' || (h.includes('changed') && !h.includes('unchanged') && !h.includes('what'))));
    const idxNote = t.headers.findIndex((h, i) => i !== idxDec && i !== idxOrigin && i !== idxChanged && (h.includes('unchanged') || h.includes('note') || h.includes('rationale')));
    const noteColIsUnchanged = idxNote >= 0 && t.headers[idxNote]!.includes('unchanged');
    const idxEv = t.headers.findIndex((h, i) => i !== idxDec && i !== idxOrigin && i !== idxChanged && (h.includes('evidence') || h.includes('source')));
    for (const r of t.rows) {
      const decision = stripCell(r[idxDec] ?? '');
      if (!decision) continue;
      const origin = stripCell(r[idxOrigin] ?? '');
      const changedRaw = idxChanged >= 0 ? stripCell(r[idxChanged] ?? '') : '';
      let unchangedNote = idxNote >= 0 ? stripCell(r[idxNote] ?? '') : undefined;
      const evidence = idxEv >= 0 ? stripCell(r[idxEv] ?? '') : '';
      const noteLooksUnchanged = Boolean(unchangedNote && (
        (noteColIsUnchanged && !/^(?:-|—|–|n\/a|none|no|false|0)(?:\b|$)/i.test(unchangedNote))
        || /^(?:unchanged|no\s+change)\b|\bunchanged\s*\(justified\)|^(?:confirmed|kept|retained)(?:\s*$|\s*[(:])/i.test(unchangedNote)
      ));
      const changed = idxChanged >= 0
        ? !(changedRaw === '' || /^(?:no|false|unchanged|0|-|—|–|n\/a|none)(?:\b|$)/i.test(changedRaw))
        : !noteLooksUnchanged;
      if (!changed && (!unchangedNote || !/unchanged\s*\(justified\)/i.test(unchangedNote)) && /unchanged/i.test(changedRaw)) {
        unchangedNote = changedRaw;
      }
      out.push({ decision, changed, origin, ...(unchangedNote ? { unchangedNote } : {}), evidence });
    }
  }
  return out;
}

/**
 * Operational parser + validator run on real Markdown planning outputs (`## Prior art & build-vs-reuse`).
 * Calls both `validateVerificationRecords` and `validateAttributionTable` directly on the plan text.
 */
export function inspectPlanPriorArt(planText: string, plan: PriorArtPlan): PriorArtCheckSummary {
  const section = extractPriorArtSection(planText);
  if (!section) {
    return { status: 'missing', tier: plan.tier, verification_records: 0, attribution_rows: 0, external_shift_count: 0, unchanged_count: 0, surfaced_unverified: [], issues: [] };
  }
  const tables = parseGfmTables(section);
  const { records: verificationRecords, unparsedLiveClaimTables } = parseVerificationTables(tables);
  const attributionRows = parseAttributionTables(tables);

  const plainMeta = section.replace(/[*_`]/g, '');
  const headlineMatch = /(?:headline\s+external\s+(?:decision\s+)?shifts|external\s+decision\s+shifts)\s*[:=]\s*(\d+)/i.exec(plainMeta);
  const claimedHeadlineExternalShifts = headlineMatch ? Number(headlineMatch[1]) : undefined;
  const overlayMatch = /overlay\s+on\s+existing\s+design\s*[:=]\s*(yes|true|undisclosed)/i.exec(plainMeta);
  const disclosedMatch = /disclosed\s+overlay\s*[:=]\s*(yes|true|no|false)/i.exec(plainMeta);
  const disclosedOverlay = disclosedMatch
    ? /^(?:yes|true)$/i.test(disclosedMatch[1]!)
    : overlayMatch ? !/^undisclosed$/i.test(overlayMatch[1]!) : undefined;

  const ver = validateVerificationRecords(verificationRecords);
  const attr = validateAttributionTable({
    rows: attributionRows,
    ...(claimedHeadlineExternalShifts !== undefined ? { claimedHeadlineExternalShifts } : {}),
    ...(overlayMatch ? { isOverlayOnExistingDesign: true, disclosedOverlay: disclosedOverlay ?? true } : {}),
  });

  const issues = [...ver.issues, ...attr.issues];
  if (plan.tier === 'deep' && unparsedLiveClaimTables > 0) {
    issues.push({
      code: 'UNPARSEABLE_VERIFICATION_TABLE',
      subject: 'verification_table',
      detail: 'Deep plan claims verified_live in a table missing required columns (Candidate, Kind, Claim Status, URL, HTTP, Cited As Spec, API Fields)',
    });
  }
  return {
    status: issues.length === 0 ? 'ok' : 'invalid',
    tier: plan.tier,
    verification_records: verificationRecords.length,
    attribution_rows: attributionRows.length,
    external_shift_count: attr.externalShiftCount,
    unchanged_count: attr.unchangedCount,
    surfaced_unverified: ver.surfacedUnverified,
    issues,
  };
}

function isNonNegFinite(v: unknown): v is number { return typeof v === 'number' && Number.isFinite(v) && v >= 0; }

function parsePriorArtSnapshot(file: string): PriorArtBudgetSnapshot {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e: unknown) { throw new RunError('ARTIFACT_SCHEMA', `${file}: invalid JSON (${e instanceof Error ? e.message : String(e)})`, 3); }
  const s = raw as Partial<PriorArtBudgetSnapshot> | null;
  const c = s?.ceilings, calls = s?.calls;
  const valid = Boolean(
    s && typeof s === 'object' && s.schema_version === 1 && VALID_TIERS.has(s.tier as PriorArtTier)
    && c && isNonNegFinite(c.max_cited_sources) && isNonNegFinite(c.max_tool_calls) && isNonNegFinite(c.max_searches) && isNonNegFinite(c.max_wall_clock_min) && isNonNegFinite(c.max_passes)
    && isNonNegFinite(s.started_at_ms) && isNonNegFinite(s.last_at_ms) && isNonNegFinite(s.passes)
    && calls && isNonNegFinite(calls.search) && isNonNegFinite(calls.verification) && isNonNegFinite(calls.substantive) && isNonNegFinite(calls.failed) && isNonNegFinite(calls.total)
    && Array.isArray(s.cited_sources) && s.cited_sources.every(e => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'boolean')
    && typeof s.terminated === 'boolean'
    && Array.isArray(s.invariance_log) && s.invariance_log.every(e => typeof e === 'string')
    && Array.isArray(s.open_forks) && s.open_forks.every(e => typeof e === 'string'),
  );
  if (!valid) throw new RunError('ARTIFACT_SCHEMA', `${file}: malformed prior-art.json snapshot`, 3);
  return s as PriorArtBudgetSnapshot;
}

export function loadPriorArtRuntime(outDir: string): PriorArtBudgetSummary | undefined {
  const file = path.join(outDir, PRIOR_ART_FILE);
  if (!fs.existsSync(file)) return undefined;
  return PriorArtBudgetTracker.fromSnapshot(parsePriorArtSnapshot(file)).summary();
}

export function formatPriorArtBudgetLine(summary: PriorArtBudgetSummary): string {
  const c = summary.ceilings ?? PRIOR_ART_CEILINGS[summary.tier];
  const st = summary.terminated ? `terminated(${summary.stop_reason ?? 'stopped'})` : 'active';
  return `PRIOR_ART_BUDGET: status=${st} tier=${summary.tier} calls=${summary.calls.total}/${c.max_tool_calls} failed=${summary.calls.failed} searches=${summary.calls.search}/${c.max_searches} sources=${summary.cited_sources.total}/${c.max_cited_sources} elapsed_ms=${summary.elapsed_ms} forks=${summary.gate_forks_d.length}`;
}

export function formatPriorArtCheckLines(check: PriorArtCheckSummary): string[] {
  const lines = [
    `PRIOR_ART_CHECK: status=${check.status} tier=${check.tier} verified_rows=${check.verification_records} attribution_rows=${check.attribution_rows} external_shifts=${check.external_shift_count} unchanged=${check.unchanged_count} issues=${check.issues.length} surfaced_unverified=${check.surfaced_unverified.length}`,
  ];
  for (const u of check.surfaced_unverified) lines.push(`PRIOR_ART_UNVERIFIED: ${u}`);
  for (const i of check.issues) lines.push(`PRIOR_ART_VIOLATION: code=${i.code} subject=${JSON.stringify(i.subject)} detail=${i.detail}`);
  return lines;
}

interface ResearchInput { planText: string; scope: Scope; crossfire?: CrossfirePlan; kind?: 'fix' | 'feature'; existing?: PriorArtPlan; diffText?: string; changedFiles?: string[]; ambition?: AmbitionLevel }

/** How much research a plan needs, never less than `existing`. Without `crossfire` (a run with no reviewers) its risk is read from the plan and nothing is dispatched. */
export function researchNeed(o: ResearchInput): PriorArtPlan {
  const ambitionMarker = o.scope.marker?.find(t => t.startsWith('--ambition='))?.slice(11) as AmbitionLevel | undefined;
  const crossfire = o.crossfire ?? planCrossfire({ planText: o.planText, goalText: extractOriginalGoal(o.planText), diffText: o.diffText, changedFiles: o.changedFiles, mode: 'off', ambitionFlag: o.ambition, ambitionMarker, outsideEnabled: false, offline: isOffline(process.env), docsOnly: o.scope.docs_only });
  return escalatePriorArtPlan(o.existing, classifyPriorArtNeed({ kind: o.kind, scope: o.scope, crossfire, planText: o.planText, filesCount: o.changedFiles?.length }));
}

/**
 * The research a plan needs and what its section says. A deep plan with a false claim in that section is refused
 * (PRIOR_ART_CHECK_FAILED), so callers run this before they write.
 */
export function groundPlan(o: ResearchInput): { prior_art: PriorArtPlan; prior_art_check: PriorArtCheckSummary | undefined } {
  const plan = researchNeed(o);
  const check = plan.required ? inspectPlanPriorArt(o.planText, plan) : undefined;
  if (check?.status === 'invalid' && plan.tier === 'deep') {
    throw new RunError('PRIOR_ART_CHECK_FAILED', `the plan's prior-art section makes claims its own rows do not support (${check.issues.map(i => `${i.code}:${i.subject}`).join(', ')})`, 3, { lines: [formatPriorArtLine(plan), ...formatPriorArtCheckLines(check)] });
  }
  return { prior_art: plan, prior_art_check: check };
}

/** What the first `next` prints about the plan's research. */
export function researchLines(state: RunState): string[] {
  const { prior_art: plan, prior_art_runtime: runtime, prior_art_check: check } = state;
  return [...(plan ? [formatPriorArtLine(plan)] : []), ...(runtime ? [formatPriorArtBudgetLine(runtime)] : []), ...(check && check.status !== 'missing' ? formatPriorArtCheckLines(check) : [])];
}

function assertRunMutable(outDir: string, checkPlanFile?: string): RunState | undefined {
  const runFile = path.join(outDir, FILES.run);
  if (!fs.existsSync(runFile)) return undefined;
  const state = readState(outDir);
  if (TERMINAL_STATUSES.has(state.status)) {
    throw new RunError('PHASE_NOT_AWAITING', `run is ${state.status}; refusing to mutate finalized run.json via prior-art`, 3);
  }
  if (checkPlanFile) {
    const abs = canonicalPath(checkPlanFile);
    const known = [state.plan_input, state.plan_source, state.active_plan].filter(Boolean).map(p => canonicalPath(p!));
    if (known.length && !known.includes(abs)) {
      throw new RunError('PLAN_SECTIONS_INVALID', `--plan ${abs} does not match this run's plan (${known[0]})`, 3);
    }
  }
  return state;
}

function syncRunState(outDir: string, patch: { runtime?: PriorArtBudgetSummary; check?: PriorArtCheckSummary; checkPlanFile?: string }): void {
  const state = assertRunMutable(outDir, patch.checkPlanFile);
  if (!state) return;
  if (patch.runtime) state.prior_art_runtime = patch.runtime;
  if (patch.check) state.prior_art_check = patch.check;
  writeState(state);
}

interface ClassifyPlanOpts { kind?: 'fix' | 'feature'; planHeading?: string; base?: string; docsOnly?: boolean; existingPriorArt?: PriorArtPlan; outDir?: string }

function classifyPlanFile(planFile: string, opts: ClassifyPlanOpts = {}): { planText: string; priorArt: PriorArtPlan } {
  const abs = path.resolve(planFile);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new RunError('PLAN_SECTIONS_INVALID', `plan not found: ${abs}`, 3);
  const rawText = fs.readFileSync(abs, 'utf8');
  const planText = opts.planHeading ? extractHeading(rawText, opts.planHeading) : rawText;
  if (planText === undefined) throw new RunError('PLAN_SECTIONS_INVALID', `heading ${JSON.stringify(opts.planHeading)} not found in ${abs}`, 3);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-pa-'));
  try {
    const sc = scaffold(planText);
    if (sc.problem && !sc.text) throw new RunError('PLAN_SECTIONS_INVALID', `${abs}: ${sc.problem}`, 3);
    const tmpPlan = path.join(tmpDir, 'plan.md');
    fs.writeFileSync(tmpPlan, sc.text ?? wrapBare(planText));
    let scope;
    try { scope = detectScope(tmpPlan, process.cwd(), { ...(opts.docsOnly ? { docsOnly: true } : {}) }, abs); }
    catch (err: unknown) { throw new RunError('PLAN_SECTIONS_INVALID', err instanceof Error ? err.message : String(err), 3); }
    let diffText: string | undefined, changedFiles: string[] | undefined;
    if (opts.base) {
      const draft = captureDraft(process.cwd(), tmpDir, opts.outDir && fs.existsSync(opts.outDir) ? opts.outDir : tmpDir, opts.base);
      if (draft.none && !/^no code changes against /i.test(draft.none)) throw new RunError('PLAN_SECTIONS_INVALID', `--base ${opts.base}: ${draft.none}`, 3);
      if (draft.sha256) { diffText = fs.readFileSync(path.join(tmpDir, 'draft.diff'), 'utf8'); changedFiles = draft.files; }
    }
    return { planText, priorArt: researchNeed({ planText, scope, diffText, changedFiles, kind: opts.kind, existing: opts.existingPriorArt }) };
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

const VALUE_FLAGS = new Set(['--out', '--plan', '--kind', '--source-id', '--http-status', '--elapsed-ms', '--open-fork', '--would-flip', '--rationale', '--plan-heading', '--base']);
const SUB_FLAGS: Record<string, Set<string>> = {
  init: new Set(['--out', '--plan', '--kind', '--plan-heading', '--base', '--docs-only', '--reset', '--json']),
  record: new Set(['--out', '--kind', '--ok', '--failed', '--http-status', '--source-id', '--decision-changing', '--open-fork', '--elapsed-ms', '--json']),
  pass: new Set(['--out', '--would-flip', '--rationale', '--open-fork', '--elapsed-ms', '--json']),
  check: new Set(['--plan', '--out', '--kind', '--plan-heading', '--base', '--docs-only', '--json']),
  status: new Set(['--out', '--json']),
};

interface ParsedPriorArtFlags { vals: Map<string, string>; bools: Set<string>; error?: string }

function parsePriorArtFlags(sub: string, args: string[]): ParsedPriorArtFlags {
  const allowed = SUB_FLAGS[sub];
  const vals = new Map<string, string>();
  const bools = new Set<string>();
  if (!allowed) return { vals, bools, error: `unknown prior-art subcommand: ${sub}` };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    if (!raw.startsWith('--')) return { vals, bools, error: `unexpected positional argument: ${raw}` };
    const eq = raw.indexOf('=');
    const flagName = eq >= 0 ? raw.slice(0, eq) : raw;
    if (!allowed.has(flagName)) return { vals, bools, error: `unknown flag ${flagName} for prior-art ${sub}` };
    if (VALUE_FLAGS.has(flagName)) {
      const val = eq >= 0 ? raw.slice(eq + 1) : args[++i];
      if (val === undefined) return { vals, bools, error: `${flagName} needs a value` };
      vals.set(flagName, val);
    } else {
      if (eq >= 0) return { vals, bools, error: `boolean flag ${flagName} takes no value` };
      bools.add(flagName);
    }
  }
  return { vals, bools };
}

function parseTestElapsedMs(sub: string, vals: Map<string, string>): { ms?: number; error?: string } {
  const raw = vals.get('--elapsed-ms');
  if (raw === undefined) return {};
  if (process.env.GSTACK_PRIOR_ART_TEST_CLOCK !== '1') {
    return { error: `prior-art ${sub}: --elapsed-ms is test-only (requires GSTACK_PRIOR_ART_TEST_CLOCK=1)` };
  }
  if (!raw.trim()) return { error: `prior-art ${sub}: --elapsed-ms must be a non-negative number` };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { error: `prior-art ${sub}: --elapsed-ms must be a non-negative number` };
  return { ms: n };
}

function emitOut(json: boolean, lines: string[], payload: Record<string, unknown>): void {
  if (json) process.stdout.write(JSON.stringify(payload) + '\n');
  else process.stdout.write(lines.join('\n') + '\n');
}

function writeSnapshot(outDir: string, snap: PriorArtBudgetSnapshot): void {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, PRIOR_ART_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(snap, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/** Pre-validate CLI arguments before acquiring locks or creating --out. Used by bin/gstack-autoplan admission routing. */
export function preparePriorArtCommand(rawArgs: string[]): { help?: boolean; usageError?: string; outDir?: string; mutates: boolean; json?: boolean } {
  const sub = rawArgs[0];
  if (!sub || sub === '--help' || sub === '-h') return { help: true, mutates: false, json: false };
  const parsed = parsePriorArtFlags(sub, rawArgs.slice(1));
  if (parsed.error) return { usageError: parsed.error, mutates: false, json: false };
  const json = parsed.bools.has('--json');
  const outFlag = parsed.vals.get('--out');
  const outDir = outFlag ? path.resolve(outFlag) : undefined;
  if ((sub === 'init' || sub === 'record' || sub === 'pass' || sub === 'status') && !outDir) return { usageError: `prior-art ${sub} needs --out <dir>`, mutates: false, json };
  if ((sub === 'init' || sub === 'check') && !parsed.vals.get('--plan')) return { usageError: `prior-art ${sub} needs --plan <file>`, mutates: false, json };
  if (sub === 'init' || sub === 'check') {
    const k = parsed.vals.get('--kind');
    if (k !== undefined && k !== 'fix' && k !== 'feature') return { usageError: `prior-art ${sub}: --kind takes fix or feature (got ${JSON.stringify(k)})`, mutates: false, json };
  }
  if (sub === 'record') {
    const k = parsed.vals.get('--kind');
    if (k !== 'search' && k !== 'verification' && k !== 'substantive') return { usageError: 'prior-art record needs --kind search|verification|substantive', mutates: false, json };
    if (parsed.bools.has('--ok') && parsed.bools.has('--failed')) return { usageError: 'prior-art record: --ok and --failed are mutually exclusive', mutates: false, json };
    const httpRaw = parsed.vals.get('--http-status');
    if (httpRaw !== undefined) {
      const hs = httpRaw.trim() ? Number(httpRaw) : Number.NaN;
      if (!Number.isInteger(hs) || hs < 0 || hs > 599) return { usageError: 'prior-art record: --http-status must be an integer 0-599', mutates: false, json };
      if (parsed.bools.has('--ok') && (hs < 200 || hs >= 300)) return { usageError: `prior-art record: --ok conflicts with non-2xx --http-status ${hs}`, mutates: false, json };
    }
    const el = parseTestElapsedMs(sub, parsed.vals);
    if (el.error) return { usageError: el.error, mutates: false, json };
  }
  if (sub === 'pass') {
    const flip = parsed.vals.get('--would-flip')?.toLowerCase();
    if (flip !== 'yes' && flip !== 'no') return { usageError: 'prior-art pass needs --would-flip yes|no', mutates: false, json };
    if (!(parsed.vals.get('--rationale') ?? '').trim()) return { usageError: 'prior-art pass needs --rationale "<why>"', mutates: false, json };
    const el = parseTestElapsedMs(sub, parsed.vals);
    if (el.error) return { usageError: el.error, mutates: false, json };
  }
  const mutates = sub === 'init' || sub === 'record' || sub === 'pass' || (sub === 'check' && Boolean(outDir));
  return { outDir, mutates, json };
}

function handlePriorArtInit(parsed: ParsedPriorArtFlags, outDir: string, json: boolean): number {
  const planFile = parsed.vals.get('--plan')!;
  const existingState = assertRunMutable(outDir, planFile);
  const file = path.join(outDir, PRIOR_ART_FILE);
  if (fs.existsSync(file) && !parsed.bools.has('--reset')) {
    process.stderr.write(`prior-art state already exists at ${file}; pass --reset to overwrite\n`);
    return EXIT.refused;
  }
  const { priorArt } = classifyPlanFile(planFile, {
    kind: parsed.vals.get('--kind') as 'fix' | 'feature' | undefined,
    planHeading: parsed.vals.get('--plan-heading'),
    base: parsed.vals.get('--base'),
    docsOnly: parsed.bools.has('--docs-only'),
    existingPriorArt: existingState?.prior_art,
    outDir,
  });
  const tracker = new PriorArtBudgetTracker(priorArt.tier, { ceilings: priorArt.ceilings });
  writeSnapshot(outDir, tracker.toSnapshot());
  const summary = tracker.summary();
  syncRunState(outDir, { runtime: summary, checkPlanFile: planFile });
  emitOut(json, [formatPriorArtLine(priorArt), formatPriorArtBudgetLine(summary)], { prior_art: priorArt, budget: summary, file });
  return EXIT.ok;
}

function handlePriorArtRecord(parsed: ParsedPriorArtFlags, outDir: string, json: boolean): number {
  assertRunMutable(outDir);
  const file = path.join(outDir, PRIOR_ART_FILE);
  if (!fs.existsSync(file)) { process.stderr.write(`prior-art state missing: run prior-art init --out ${outDir} first\n`); return EXIT.refused; }
  const snap = parsePriorArtSnapshot(file);
  const kind = parsed.vals.get('--kind') as ResearchCallKind;
  const httpRaw = parsed.vals.get('--http-status');
  const httpStatus = httpRaw !== undefined ? Number(httpRaw) : undefined;
  const ok = !parsed.bools.has('--failed') && (httpStatus === undefined || (httpStatus >= 200 && httpStatus < 300));
  const elapsed = parseTestElapsedMs('record', parsed.vals);
  const nowMs = elapsed.ms !== undefined ? Math.max(snap.last_at_ms, snap.started_at_ms + elapsed.ms) : Math.max(snap.last_at_ms, Date.now());
  const tracker = PriorArtBudgetTracker.fromSnapshot(snap, () => nowMs);
  const decision = tracker.recordCall({
    kind, ok, httpStatus, sourceId: parsed.vals.get('--source-id'),
    decisionChanging: parsed.bools.has('--decision-changing'),
    openFork: parsed.vals.get('--open-fork'), nowMs,
  });
  writeSnapshot(outDir, tracker.toSnapshot(nowMs));
  const summary = tracker.summary(nowMs);
  syncRunState(outDir, { runtime: summary });
  const lines = [formatPriorArtBudgetLine(summary)];
  if (!decision.allowed) lines.push(`PRIOR_ART_STOP: reason=${decision.stop_reason ?? summary.stop_reason ?? 'ceiling'} escalate_forks=${summary.gate_forks_d.join(' | ') || 'none'}`);
  emitOut(json, lines, { decision, budget: summary });
  return decision.allowed ? EXIT.ok : EXIT.refused;
}

function handlePriorArtPass(parsed: ParsedPriorArtFlags, outDir: string, json: boolean): number {
  assertRunMutable(outDir);
  const file = path.join(outDir, PRIOR_ART_FILE);
  if (!fs.existsSync(file)) { process.stderr.write(`prior-art state missing: run prior-art init --out ${outDir} first\n`); return EXIT.refused; }
  const snap = parsePriorArtSnapshot(file);
  const elapsed = parseTestElapsedMs('pass', parsed.vals);
  const nowMs = elapsed.ms !== undefined ? Math.max(snap.last_at_ms, snap.started_at_ms + elapsed.ms) : Math.max(snap.last_at_ms, Date.now());
  const wasTerminated = snap.terminated;
  const tracker = PriorArtBudgetTracker.fromSnapshot(snap, () => nowMs);
  const decision = tracker.recordPassInvariance({
    wouldFlip: parsed.vals.get('--would-flip')!.toLowerCase() === 'yes',
    rationale: parsed.vals.get('--rationale')!, openFork: parsed.vals.get('--open-fork'), nowMs,
  });
  writeSnapshot(outDir, tracker.toSnapshot(nowMs));
  const summary = tracker.summary(nowMs);
  syncRunState(outDir, { runtime: summary });
  const lines = [
    ...(wasTerminated ? [] : [`PRIOR_ART_INVARIANCE: ${summary.invariance_log[summary.invariance_log.length - 1] ?? ''}`]),
    formatPriorArtBudgetLine(summary),
  ];
  const refused = wasTerminated || (decision.terminated && decision.stop_reason !== 'decision_invariant');
  if (refused) lines.push(`PRIOR_ART_STOP: reason=${decision.stop_reason ?? summary.stop_reason ?? 'terminated'} escalate_forks=${summary.gate_forks_d.join(' | ') || 'none'}`);
  emitOut(json, lines, { decision, budget: summary });
  return refused ? EXIT.refused : EXIT.ok;
}

function handlePriorArtCheck(parsed: ParsedPriorArtFlags, outDir: string | undefined, json: boolean): number {
  const planFile = parsed.vals.get('--plan')!;
  const existingState = outDir ? assertRunMutable(outDir, planFile) : undefined;
  const { planText, priorArt } = classifyPlanFile(planFile, {
    kind: parsed.vals.get('--kind') as 'fix' | 'feature' | undefined,
    planHeading: parsed.vals.get('--plan-heading'),
    base: parsed.vals.get('--base'),
    docsOnly: parsed.bools.has('--docs-only'),
    existingPriorArt: existingState?.prior_art,
    outDir,
  });
  const check = inspectPlanPriorArt(planText, priorArt);
  if (outDir) syncRunState(outDir, { check, checkPlanFile: planFile });
  emitOut(json, [formatPriorArtLine(priorArt), ...formatPriorArtCheckLines(check)], { prior_art: priorArt, check });
  return check.status === 'invalid' ? EXIT.refused : EXIT.ok;
}

/** Operational CLI entrypoint for `bin/gstack-autoplan prior-art <init|record|pass|check|status>`. */
export function runPriorArtCommand(rawArgs: string[], json: boolean): number {
  const prep = preparePriorArtCommand(rawArgs);
  if (prep.help) {
    process.stdout.write([
      'gstack-autoplan prior-art <init|record|pass|check|status> [flags]',
      '  init   --out <dir> --plan <file> [--kind fix|feature] [--plan-heading <h>] [--base <ref>] [--docs-only] [--reset] [--json]',
      '  record --out <dir> --kind search|verification|substantive [--ok|--failed] [--http-status <n>] [--source-id <id>] [--decision-changing] [--open-fork <text>] [--json]',
      '  pass   --out <dir> --would-flip yes|no --rationale "<why>" [--open-fork <text>] [--json]',
      '  check  --plan <file> [--out <dir>] [--kind fix|feature] [--plan-heading <h>] [--base <ref>] [--docs-only] [--json]',
      '  status --out <dir> [--json]',
      '  Verification GFM columns (inside ## Implementation plan -> ## Prior art & build-vs-reuse):',
      '    | Candidate | Kind (pr_or_issue|repo_license|search_snippet|spec_or_doc) | Claim Status (verified_live|failed_fetch|unmerged_proposal|snippet_only|unverified) | URL (https://...) | HTTP (200|HTTP/1.1 200 OK|404|504) | Cited As Spec (yes|no) | API Fields (state=..., merged=..., draft=..., closed_at=..., default_branch=..., checked_branch=..., license.spdx_id=...) |',
      `  Q4 Attribution Origins: ${DECISION_ORIGINS.join(', ')}`,
    ].join('\n') + '\n');
    return EXIT.ok;
  }
  if (prep.usageError) { process.stderr.write(`${prep.usageError}\n`); return EXIT.usage; }
  const sub = rawArgs[0]!;
  const parsed = parsePriorArtFlags(sub, rawArgs.slice(1));
  try {
    if (sub === 'init') return handlePriorArtInit(parsed, prep.outDir!, json);
    if (sub === 'record') return handlePriorArtRecord(parsed, prep.outDir!, json);
    if (sub === 'pass') return handlePriorArtPass(parsed, prep.outDir!, json);
    if (sub === 'check') return handlePriorArtCheck(parsed, prep.outDir, json);
    if (sub === 'status') {
      const summary = loadPriorArtRuntime(prep.outDir!);
      if (!summary) { process.stderr.write(`no prior-art.json in ${prep.outDir}\n`); return EXIT.refused; }
      const lines = [formatPriorArtBudgetLine(summary)];
      if (summary.gate_forks_d.length) lines.push(`PRIOR_ART_FORKS: ${summary.gate_forks_d.join(' | ')}`);
      emitOut(json, lines, { budget: summary });
      return EXIT.ok;
    }
    return EXIT.usage;
  } catch (e: unknown) {
    if (e instanceof RunError) {
      process.stderr.write(resultLine('gstack-autoplan prior-art', e.code, e.detail) + '\n');
      return e.exit;
    }
    process.stderr.write(`gstack-autoplan prior-art: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT.fail;
  }
}
