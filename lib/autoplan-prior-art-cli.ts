/**
 * autoplan-prior-art-cli — operational CLI and Markdown plan inspection for
 * Phase 0.25 prior-art grounding (`bin/gstack-autoplan prior-art ...` and
 * automatic enforcement inside `lib/autoplan-run.ts`).
 *
 * Persists dual-ceiling research budget state to `<out>/prior-art.json` (and
 * mirrors summaries into `<out>/run.json` when present) and parses real
 * `## Prior art & build-vs-reuse` Markdown sections to mechanically run
 * `validateVerificationRecords` and `validateAttributionTable`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { extractOriginalGoal, isOffline, planCrossfire } from './autoplan-crossfire';
import type { AutoplanKind } from './autoplan-lean';
import { scaffold, wrapBare } from './autoplan-plan-text';
import {
  DECISION_ORIGINS,
  PRIOR_ART_CEILINGS,
  PriorArtBudgetTracker,
  classifyPriorArtNeed,
  formatPriorArtLine,
  validateAttributionTable,
  validateVerificationRecords,
  type AttributionRow,
  type PriorArtBudgetSnapshot,
  type PriorArtBudgetSummary,
  type PriorArtCheckSummary,
  type PriorArtPlan,
  type ResearchCallKind,
  type VerificationRecord,
} from './autoplan-prior-art';
import { detectScope } from './autoplan-prompts';
import { FILES, readState, writeState } from './autoplan-state';
import { EXIT } from './headless-artifacts';

const PRIOR_ART_FILE = 'prior-art.json';

interface GfmTable {
  headers: string[];
  rows: string[][];
}

function stripCell(raw: string): string {
  return raw.trim().replace(/^[`*_~]+|[`*_~]+$/g, '').trim();
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(c => c.trim());
}

function extractPriorArtSection(planText: string): string | undefined {
  const lines = planText.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+Prior\s+art\b/i.test(lines[i]!)) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function parseGfmTables(markdown: string): GfmTable[] {
  const lines = markdown.split(/\r?\n/);
  const tables: GfmTable[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (!line.includes('|')) continue;
    const sep = lines[i + 1]!;
    if (!/^\s*\|?[\s:-]+\|[\s|:-]*$/.test(sep)) continue;
    const headers = splitRow(line).map(h => h.toLowerCase());
    const rows: string[][] = [];
    let j = i + 2;
    while (j < lines.length && lines[j]!.includes('|') && !/^\s*(?:```|~~~)/.test(lines[j]!)) {
      const cells = splitRow(lines[j]!);
      if (cells.some(c => c.length > 0)) rows.push(cells);
      j++;
    }
    if (headers.length >= 2 && rows.length > 0) tables.push({ headers, rows });
    i = j - 1;
  }
  return tables;
}

function parseKvFields(text: string): VerificationRecord['apiFields'] {
  const out: NonNullable<VerificationRecord['apiFields']> = {};
  let found = false;
  const pull = (re: RegExp) => re.exec(text)?.[1]?.trim();
  const state = pull(/\bstate=([^\s,;)]+)/i);
  if (state) { out.state = state.toLowerCase(); found = true; }
  const merged = pull(/\bmerged=(true|false)/i);
  if (merged) { out.merged = merged.toLowerCase() === 'true'; found = true; }
  const draft = pull(/\bdraft=(true|false)/i);
  if (draft) { out.draft = draft.toLowerCase() === 'true'; found = true; }
  const closedAt = pull(/\bclosed_at=([^\s,;)]+)/i);
  if (closedAt) { out.closed_at = closedAt.toLowerCase() === 'null' ? null : closedAt; found = true; }
  const defaultBranch = pull(/\bdefault_branch=([^\s,;)]+)/i);
  if (defaultBranch) { out.default_branch = defaultBranch; found = true; }
  const checkedBranch = pull(/\bchecked_branch=([^\s,;)]+)/i);
  if (checkedBranch) { out.checked_branch = checkedBranch; found = true; }
  const spdx = pull(/\b(?:license\.spdx_id|license_spdx_id|spdx)=([^\s,;)]+)/i);
  if (spdx) { out.license_spdx_id = spdx; found = true; }
  return found ? out : undefined;
}

function normalizeClaimStatus(raw: string): VerificationRecord['claimStatus'] {
  const v = raw.toLowerCase().replace(/[`*\s-]+/g, '_').replace(/^_+|_+$/g, '');
  if (v === 'verified_live' || v === 'verified') return 'verified_live';
  if (v === 'failed_fetch' || v === 'failed') return 'failed_fetch';
  if (v === 'unmerged_proposal' || v === 'unmerged') return 'unmerged_proposal';
  if (v === 'snippet_only' || v === 'snippet') return 'snippet_only';
  return 'unverified';
}

function normalizeSourceKind(raw: string): VerificationRecord['sourceKind'] {
  const v = raw.toLowerCase().replace(/[`*\s-]+/g, '_').replace(/^_+|_+$/g, '');
  if (v === 'pr_or_issue' || v === 'pr' || v === 'issue') return 'pr_or_issue';
  if (v === 'repo_license' || v === 'license') return 'repo_license';
  if (v === 'search_snippet' || v === 'snippet') return 'search_snippet';
  return 'spec_or_doc';
}

function parseVerificationTables(tables: readonly GfmTable[]): VerificationRecord[] {
  const out: VerificationRecord[] = [];
  for (const t of tables) {
    const idxCand = t.headers.findIndex(h => h.includes('candidate') || h.includes('source'));
    const idxStatus = t.headers.findIndex(h => h.includes('claim') || h.includes('verification') || h === 'status');
    const idxKind = t.headers.findIndex(h => h.includes('kind') || h.includes('type'));
    if (idxCand < 0 || idxStatus < 0 || idxKind < 0) continue;
    const idxUrl = t.headers.findIndex(h => h.includes('url'));
    const idxHttp = t.headers.findIndex(h => h.includes('http'));
    const idxSpec = t.headers.findIndex(h => h.includes('spec'));
    const idxApi = t.headers.findIndex(h => h.includes('api') || h.includes('field'));
    for (const r of t.rows) {
      const candidate = stripCell(r[idxCand] ?? '');
      if (!candidate) continue;
      const urlRaw = idxUrl >= 0 ? stripCell(r[idxUrl] ?? '') : '';
      const fetchedUrl = urlRaw && urlRaw !== '-' && !/^none$/i.test(urlRaw) ? urlRaw : undefined;
      const httpRaw = idxHttp >= 0 ? stripCell(r[idxHttp] ?? '').toLowerCase() : '';
      const httpOk = !httpRaw || httpRaw === '-'
        ? undefined
        : /^(?:http\s+)?2\d\d(?:\b|$)|^(?:ok|true|yes)$/.test(httpRaw)
          ? true
          : /^(?:http\s+)?[45]\d\d(?:\b|$)|^(?:fail|failed|false|no|timeout|error)\b/.test(httpRaw)
            ? false
            : undefined;
      const specRaw = idxSpec >= 0 ? stripCell(r[idxSpec] ?? '').toLowerCase() : '';
      const citedAsSpec = specRaw ? /^(?:yes|true|spec)$/.test(specRaw) : undefined;
      const apiFields = idxApi >= 0 ? parseKvFields((r[idxApi] ?? '').replace(/`/g, '')) : undefined;
      out.push({
        candidate,
        sourceKind: normalizeSourceKind(stripCell(r[idxKind] ?? '')),
        claimStatus: normalizeClaimStatus(stripCell(r[idxStatus] ?? '')),
        ...(fetchedUrl ? { fetchedUrl } : {}),
        ...(httpOk !== undefined ? { httpOk } : {}),
        ...(citedAsSpec !== undefined ? { citedAsSpec } : {}),
        ...(apiFields ? { apiFields } : {}),
      });
    }
  }
  return out;
}

function parseAttributionTables(tables: readonly GfmTable[]): AttributionRow[] {
  const out: AttributionRow[] = [];
  for (const t of tables) {
    const idxDec = t.headers.findIndex(h => h.includes('decision') || h.includes('change'));
    const idxOrigin = t.headers.findIndex(h => h.includes('origin'));
    if (idxDec < 0 || idxOrigin < 0) continue;
    const idxChanged = t.headers.findIndex(h => h.includes('changed') || h === 'shifted');
    const idxNote = t.headers.findIndex(h => h.includes('unchanged') || h.includes('note') || h.includes('rationale'));
    const idxEv = t.headers.findIndex(h => h.includes('evidence') || h.includes('source'));
    for (const r of t.rows) {
      const decision = stripCell(r[idxDec] ?? '');
      if (!decision) continue;
      const origin = stripCell(r[idxOrigin] ?? '');
      const unchangedNote = idxNote >= 0 ? stripCell(r[idxNote] ?? '') : undefined;
      const evidence = idxEv >= 0 ? stripCell(r[idxEv] ?? '') : '';
      const changed = idxChanged >= 0
        ? !/^(?:no|false|unchanged|0)$/.test(stripCell(r[idxChanged] ?? '').toLowerCase())
        : !/unchanged\s*\(justified\)/i.test(unchangedNote ?? '');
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
    return {
      status: 'missing',
      tier: plan.tier,
      verification_records: 0,
      attribution_rows: 0,
      external_shift_count: 0,
      unchanged_count: 0,
      surfaced_unverified: [],
      issues: [],
    };
  }
  const tables = parseGfmTables(section);
  const verificationRecords = parseVerificationTables(tables);
  const attributionRows = parseAttributionTables(tables);

  const headlineMatch = /(?:headline\s+external\s+(?:decision\s+)?shifts|external\s+decision\s+shifts)\s*[:=]\s*(\d+)/i.exec(section);
  const claimedHeadlineExternalShifts = headlineMatch ? Number(headlineMatch[1]) : undefined;
  const overlayMatch = /overlay\s+on\s+existing\s+design\s*[:=]\s*(yes|true)/i.test(section);
  const disclosedMatch = /disclosed\s+overlay\s*[:=]\s*(yes|true|no|false)/i.exec(section);
  const disclosedOverlay = disclosedMatch ? /^(?:yes|true)$/i.test(disclosedMatch[1]!) : undefined;

  const ver = validateVerificationRecords(verificationRecords);
  const attr = validateAttributionTable({
    rows: attributionRows,
    ...(claimedHeadlineExternalShifts !== undefined ? { claimedHeadlineExternalShifts } : {}),
    ...(overlayMatch ? { isOverlayOnExistingDesign: true, disclosedOverlay: disclosedOverlay ?? false } : {}),
  });

  const issues = [...ver.issues, ...attr.issues];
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

export function loadPriorArtRuntime(outDir: string): PriorArtBudgetSummary | undefined {
  const file = path.join(outDir, PRIOR_ART_FILE);
  if (!fs.existsSync(file)) return undefined;
  const snap = JSON.parse(fs.readFileSync(file, 'utf8')) as PriorArtBudgetSnapshot;
  return PriorArtBudgetTracker.fromSnapshot(snap).summary();
}

export function formatPriorArtBudgetLine(summary: PriorArtBudgetSummary): string {
  const c = PRIOR_ART_CEILINGS[summary.tier];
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

function syncRunState(outDir: string, patch: { runtime?: PriorArtBudgetSummary; check?: PriorArtCheckSummary }): void {
  const runFile = path.join(outDir, FILES.run);
  if (!fs.existsSync(runFile)) return;
  const state = readState(outDir);
  if (patch.runtime) state.prior_art_runtime = patch.runtime;
  if (patch.check) state.prior_art_check = patch.check;
  writeState(state);
}

function classifyPlanFile(planFile: string, kind?: AutoplanKind): { planText: string; priorArt: PriorArtPlan } {
  const abs = path.resolve(planFile);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`plan not found: ${abs}`);
  const planText = fs.readFileSync(abs, 'utf8');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-pa-'));
  try {
    const sc = scaffold(planText);
    const tmpPlan = path.join(tmpDir, 'plan.md');
    fs.writeFileSync(tmpPlan, sc.text ?? wrapBare(planText));
    const scope = detectScope(tmpPlan, process.cwd(), {}, abs);
    const crossfire = planCrossfire({
      planText,
      goalText: extractOriginalGoal(planText),
      mode: 'auto',
      outsideEnabled: false,
      offline: isOffline(process.env),
      docsOnly: scope.docs_only,
    });
    return { planText, priorArt: classifyPriorArtNeed({ kind, scope, crossfire, planText }) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function argVal(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === name) return args[i + 1];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return undefined;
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

function handlePriorArtInit(args: string[], outDir: string | undefined, json: boolean): number {
  if (!outDir) { process.stderr.write('prior-art init needs --out <dir>\n'); return EXIT.usage; }
  const planFile = argVal(args, '--plan');
  if (!planFile) { process.stderr.write('prior-art init needs --plan <file>\n'); return EXIT.usage; }
  const kind = argVal(args, '--kind') as AutoplanKind | undefined;
  const { priorArt } = classifyPlanFile(planFile, kind);
  const tracker = new PriorArtBudgetTracker(priorArt.tier, { ceilings: priorArt.ceilings });
  writeSnapshot(outDir, tracker.toSnapshot());
  const summary = tracker.summary();
  syncRunState(outDir, { runtime: summary });
  emitOut(json, [formatPriorArtLine(priorArt), formatPriorArtBudgetLine(summary)], { prior_art: priorArt, budget: summary, file: path.join(outDir, PRIOR_ART_FILE) });
  return EXIT.ok;
}

function handlePriorArtRecord(args: string[], outDir: string | undefined, json: boolean): number {
  if (!outDir) { process.stderr.write('prior-art record needs --out <dir>\n'); return EXIT.usage; }
  const file = path.join(outDir, PRIOR_ART_FILE);
  if (!fs.existsSync(file)) { process.stderr.write(`prior-art state missing: run prior-art init --out ${outDir} first\n`); return EXIT.refused; }
  const snap = JSON.parse(fs.readFileSync(file, 'utf8')) as PriorArtBudgetSnapshot;
  const kind = argVal(args, '--kind') as ResearchCallKind | undefined;
  if (kind !== 'search' && kind !== 'verification' && kind !== 'substantive') {
    process.stderr.write('prior-art record needs --kind search|verification|substantive\n');
    return EXIT.usage;
  }
  const ok = !args.includes('--failed');
  const httpStatusRaw = argVal(args, '--http-status');
  const httpStatus = httpStatusRaw !== undefined ? Number(httpStatusRaw) : undefined;
  if (httpStatus !== undefined && (!Number.isFinite(httpStatus) || httpStatus < 0)) {
    process.stderr.write('prior-art record: --http-status must be a non-negative number\n');
    return EXIT.usage;
  }
  const elapsedRaw = argVal(args, '--elapsed-ms');
  const elapsedNum = elapsedRaw !== undefined ? Number(elapsedRaw) : undefined;
  if (elapsedNum !== undefined && (!Number.isFinite(elapsedNum) || elapsedNum < 0)) {
    process.stderr.write('prior-art record: --elapsed-ms must be a non-negative number\n');
    return EXIT.usage;
  }
  const nowMs = elapsedNum !== undefined ? snap.started_at_ms + elapsedNum : Date.now();
  const tracker = PriorArtBudgetTracker.fromSnapshot(snap, () => nowMs);
  const decision = tracker.recordCall({
    kind,
    ok,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    sourceId: argVal(args, '--source-id'),
    decisionChanging: args.includes('--decision-changing'),
    openFork: argVal(args, '--open-fork'),
    nowMs,
  });
  writeSnapshot(outDir, tracker.toSnapshot(nowMs));
  const summary = tracker.summary(nowMs);
  syncRunState(outDir, { runtime: summary });
  const lines = [formatPriorArtBudgetLine(summary)];
  if (!decision.allowed || decision.terminated) {
    lines.push(`PRIOR_ART_STOP: reason=${decision.stop_reason ?? summary.stop_reason ?? 'ceiling'} escalate_forks=${summary.gate_forks_d.join(' | ') || 'none'}`);
  }
  emitOut(json, lines, { decision, budget: summary });
  return (!decision.allowed || decision.terminated) ? EXIT.refused : EXIT.ok;
}

function handlePriorArtPass(args: string[], outDir: string | undefined, json: boolean): number {
  if (!outDir) { process.stderr.write('prior-art pass needs --out <dir>\n'); return EXIT.usage; }
  const file = path.join(outDir, PRIOR_ART_FILE);
  if (!fs.existsSync(file)) { process.stderr.write(`prior-art state missing: run prior-art init --out ${outDir} first\n`); return EXIT.refused; }
  const flipRaw = argVal(args, '--would-flip')?.toLowerCase();
  if (flipRaw !== 'yes' && flipRaw !== 'no') { process.stderr.write('prior-art pass needs --would-flip yes|no\n'); return EXIT.usage; }
  const rationale = argVal(args, '--rationale') ?? '';
  if (!rationale.trim()) { process.stderr.write('prior-art pass needs --rationale "<why>"\n'); return EXIT.usage; }
  const snap = JSON.parse(fs.readFileSync(file, 'utf8')) as PriorArtBudgetSnapshot;
  const elapsedRaw = argVal(args, '--elapsed-ms');
  const elapsedNum = elapsedRaw !== undefined ? Number(elapsedRaw) : undefined;
  if (elapsedNum !== undefined && (!Number.isFinite(elapsedNum) || elapsedNum < 0)) {
    process.stderr.write('prior-art pass: --elapsed-ms must be a non-negative number\n');
    return EXIT.usage;
  }
  const nowMs = elapsedNum !== undefined ? snap.started_at_ms + elapsedNum : Date.now();
  const wasTerminated = snap.terminated;
  const tracker = PriorArtBudgetTracker.fromSnapshot(snap, () => nowMs);
  const decision = tracker.recordPassInvariance({
    wouldFlip: flipRaw === 'yes',
    rationale,
    openFork: argVal(args, '--open-fork'),
    nowMs,
  });
  writeSnapshot(outDir, tracker.toSnapshot(nowMs));
  const summary = tracker.summary(nowMs);
  syncRunState(outDir, { runtime: summary });
  const lines = [
    ...(wasTerminated ? [] : [`PRIOR_ART_INVARIANCE: ${summary.invariance_log[summary.invariance_log.length - 1] ?? ''}`]),
    formatPriorArtBudgetLine(summary),
  ];
  const refused = wasTerminated || (decision.terminated && decision.stop_reason !== 'decision_invariant');
  if (refused) {
    lines.push(`PRIOR_ART_STOP: reason=${decision.stop_reason ?? summary.stop_reason ?? 'terminated'} escalate_forks=${summary.gate_forks_d.join(' | ') || 'none'}`);
  }
  emitOut(json, lines, { decision, budget: summary });
  return refused ? EXIT.refused : EXIT.ok;
}

function handlePriorArtCheck(args: string[], outDir: string | undefined, json: boolean): number {
  const planFile = argVal(args, '--plan');
  if (!planFile) { process.stderr.write('prior-art check needs --plan <file>\n'); return EXIT.usage; }
  const kind = argVal(args, '--kind') as AutoplanKind | undefined;
  const { planText, priorArt } = classifyPlanFile(planFile, kind);
  const check = inspectPlanPriorArt(planText, priorArt);
  if (outDir) syncRunState(outDir, { check });
  emitOut(json, [formatPriorArtLine(priorArt), ...formatPriorArtCheckLines(check)], { prior_art: priorArt, check });
  return check.status === 'invalid' ? EXIT.refused : EXIT.ok;
}

type LockFn = <T>(out: string, fn: () => T, opts?: { steal?: boolean; waitMs?: number }) => T;

/** Operational CLI entrypoint for `bin/gstack-autoplan prior-art <init|record|pass|check|status>`. */
export function runPriorArtCommand(rawArgs: string[], json: boolean, withLock?: LockFn): number {
  const sub = rawArgs[0];
  const args = rawArgs.slice(1);
  const outFlag = argVal(args, '--out');
  const outDir = outFlag ? path.resolve(outFlag) : undefined;
  const locked = <T>(fn: () => T): T => (outDir && withLock ? withLock(outDir, fn, { waitMs: 15_000 }) : fn());
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write([
      'gstack-autoplan prior-art <init|record|pass|check|status> [flags]',
      '  init   --out <dir> --plan <file> [--kind fix|feature] [--json]',
      '  record --out <dir> --kind search|verification|substantive (--ok|--failed) [--http-status <n>] [--source-id <id>] [--decision-changing] [--open-fork <text>] [--elapsed-ms <n>] [--json]',
      '  pass   --out <dir> --would-flip yes|no --rationale "<why>" [--open-fork <text>] [--elapsed-ms <n>] [--json]',
      `  check  --plan <file> [--out <dir>] [--json]   (allowed Origins: ${DECISION_ORIGINS.join(', ')})`,
      '  status --out <dir> [--json]',
    ].join('\n') + '\n');
    return EXIT.ok;
  }
  try {
    if (sub === 'init') return locked(() => handlePriorArtInit(args, outDir, json));
    if (sub === 'record') return locked(() => handlePriorArtRecord(args, outDir, json));
    if (sub === 'pass') return locked(() => handlePriorArtPass(args, outDir, json));
    if (sub === 'check') return locked(() => handlePriorArtCheck(args, outDir, json));
    if (sub === 'status') {
      if (!outDir) { process.stderr.write('prior-art status needs --out <dir>\n'); return EXIT.usage; }
      const summary = loadPriorArtRuntime(outDir);
      if (!summary) { process.stderr.write(`no prior-art.json in ${outDir}\n`); return EXIT.refused; }
      const lines = [formatPriorArtBudgetLine(summary)];
      if (summary.gate_forks_d.length) lines.push(`PRIOR_ART_FORKS: ${summary.gate_forks_d.join(' | ')}`);
      emitOut(json, lines, { budget: summary });
      return EXIT.ok;
    }
    process.stderr.write(`unknown prior-art subcommand: ${sub}\n`);
    return EXIT.usage;
  } catch (e: unknown) {
    process.stderr.write(`gstack-autoplan prior-art: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT.fail;
  }
}
