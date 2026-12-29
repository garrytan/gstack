/**
 * Redesign task-preservation guard (--before / --kept / --intent).
 *
 * Proves that a redesigned page keeps every real interactive task from before
 * the redesign (or from a pre-frozen intent.json manifest): primary navigation
 * destinations, forms with their fields and submit wiring, submit/action
 * buttons, CTA links, and standalone controls. Matches working outcomes via
 * exact 1-to-1 maximum-weight bipartite matching so surviving label strings or
 * a single remaining duplicate button cannot mask deleted or broken controls.
 *
 * Returns inconclusive (exit 3) when either page is blank or an unhydrated SPA
 * mount shell rather than silently passing. Zero third-party dependencies.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NO_BROWSER, pickEngine, render, renderWithBrowse, type RenderResult as EngineResult, type RenderSpec, type RenderStep } from '../aside-render';
import { redactText, redactUrl } from './app-input';
import {
  checkHydration, extractStaticSnapshot, normalizeHref, normText, originOf,
  type ControlKind, type ControlOutcome, type ControlRecord, type PageSnapshot,
} from './redesign-extract';
import { installScript, probeScript } from './render-probe';
import { composedWaitExpression } from './render-probe-app';
import type { RenderOptions } from './render';
import { formatFinding, formatSummary, oneLine, relPath, summarize, type Finding, type Summary } from './report';
import { collectFiles } from './static';

export { checkHydration, extractStaticSnapshot, normalizeHref, originOf, type ControlKind, type ControlOutcome, type ControlRecord, type PageSnapshot };

export interface IntentTask {
  id: string;
  kind?: ControlKind | 'control';
  label?: string;
  aliases?: string[];
  href?: string;
  action?: string;
  method?: string;
  outcome?: string;
  landmark?: string;
  minCount?: number;
  fields?: string[];
}

export interface IntentRetired {
  label?: string;
  href?: string;
  action?: string;
  kind?: ControlKind | 'control';
  reason?: string;
}

export interface IntentRename {
  from?: string;
  to?: string;
  fromHref?: string;
  toHref?: string;
  fromAction?: string;
  toAction?: string;
}

export interface IntentManifest {
  version?: number;
  tasks?: IntentTask[];
  retired?: IntentRetired[];
  renames?: IntentRename[];
  strictBefore?: boolean;
}

export interface ExpectedTask {
  id: string;
  kind: ControlKind | 'control';
  label: string;
  rawLabel: string;
  aliases: string[];
  landmark: string;
  context: string;
  outcome: ControlOutcome;
  altHrefs: string[];
  altActions: string[];
  sourceLine: number;
}

export interface KeptOutcome {
  status: 'pass' | 'fail' | 'inconclusive';
  reason?: string;
  matched: number;
  total: number;
  missing: number;
  broken: number;
  beforeSource?: string;
  afterSource: string;
  findings: Finding[];
  summary: Summary;
  exitCode: 0 | 2 | 3;
  renderStatus: string;
}

export interface KeptCheckOptions {
  before?: string;
  afterPaths: string[];
  afterUrls?: string[];
  intentFile?: string;
  waitFor?: string;
  render?: boolean;
  cwd?: string;
  engine?: RenderOptions['engine'];
  run?: RenderOptions['run'];
}

const MAX_MIN_COUNT = 500;
const VALID_KINDS = new Set(['form', 'submit', 'button', 'nav-link', 'link', 'input', 'control']);
const FIELD_SYNONYMS: Record<string, string[]> = {
  q: ['search', 'query', 'keyword', 'term'],
  search: ['q', 'query', 'keyword', 'term'],
  query: ['q', 'search', 'keyword', 'term'],
  email: ['user_email', 'email_address', 'mail'],
  password: ['pass', 'passwd', 'user_password'],
  name: ['full_name', 'fullname', 'customer_name'],
  card: ['card_number', 'cc_number', 'cardnumber', 'payment_card'],
  phone: ['tel', 'telephone', 'phone_number'],
  message: ['body', 'comment', 'details', 'description', 'notes'],
};

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const safeField = (s: string): string => oneLine(redactText(s)).replace(/ \| fix: /g, ' / fix: ');
const safeSource = (s: string, cwd?: string): string => (/^https?:\/\//i.test(s) ? redactUrl(s) : cwd ? oneLine(relPath(s, cwd)) : s);

function checkOptionalStr(obj: Record<string, unknown>, key: string, ctx: string): void {
  if (obj[key] !== undefined && typeof obj[key] !== 'string') throw new Error(`${ctx}: "${key}" must be a string`);
}

function checkOptionalStrArr(obj: Record<string, unknown>, key: string, ctx: string): void {
  if (obj[key] === undefined) return;
  if (!Array.isArray(obj[key]) || !(obj[key] as unknown[]).every((x) => typeof x === 'string')) {
    throw new Error(`${ctx}: "${key}" must be an array of strings`);
  }
}

/** Parse and strictly validate an optional pre-frozen intent.json manifest. */
export function parseIntentManifest(raw: string, file: string): IntentManifest {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (e) {
    throw new Error(`--intent ${file} is not valid JSON: ${(e as Error).message}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`--intent ${file} must be a JSON object`);
  if (parsed.strictBefore !== undefined && typeof parsed.strictBefore !== 'boolean') {
    throw new Error(`--intent ${file}: strictBefore must be a boolean`);
  }
  if (parsed.tasks !== undefined) {
    if (!Array.isArray(parsed.tasks)) throw new Error(`--intent ${file}: tasks must be an array`);
    parsed.tasks.forEach((item, idx) => {
      const ctx = `--intent ${file} tasks[${idx}]`;
      if (!isPlainObject(item)) throw new Error(`${ctx} must be an object`);
      if (typeof item.id !== 'string' || !item.id.trim()) throw new Error(`${ctx}: "id" must be a non-empty string`);
      if (item.kind !== undefined && (typeof item.kind !== 'string' || !VALID_KINDS.has(item.kind))) {
        throw new Error(`${ctx}: invalid kind "${String(item.kind)}"`);
      }
      for (const k of ['label', 'href', 'action', 'method', 'outcome', 'landmark']) checkOptionalStr(item, k, ctx);
      for (const k of ['aliases', 'fields']) checkOptionalStrArr(item, k, ctx);
      if (item.minCount !== undefined) {
        if (typeof item.minCount !== 'number' || !Number.isInteger(item.minCount) || item.minCount < 1 || item.minCount > MAX_MIN_COUNT) {
          throw new Error(`${ctx}: minCount must be an integer between 1 and ${MAX_MIN_COUNT}`);
        }
      }
    });
  }
  if (parsed.retired !== undefined) {
    if (!Array.isArray(parsed.retired)) throw new Error(`--intent ${file}: retired must be an array`);
    parsed.retired.forEach((item, idx) => {
      const ctx = `--intent ${file} retired[${idx}]`;
      if (!isPlainObject(item)) throw new Error(`${ctx} must be an object`);
      for (const k of ['label', 'href', 'action', 'kind', 'reason']) checkOptionalStr(item, k, ctx);
    });
  }
  if (parsed.renames !== undefined) {
    if (!Array.isArray(parsed.renames)) throw new Error(`--intent ${file}: renames must be an array`);
    parsed.renames.forEach((item, idx) => {
      const ctx = `--intent ${file} renames[${idx}]`;
      if (!isPlainObject(item)) throw new Error(`${ctx} must be an object`);
      for (const k of ['from', 'to', 'fromHref', 'toHref', 'fromAction', 'toAction']) checkOptionalStr(item, k, ctx);
    });
  }
  return parsed as IntentManifest;
}

function isRetired(c: ControlRecord, retired: IntentRetired[], baseOrigin?: string): boolean {
  return retired.some((r) => {
    if (r.kind && r.kind !== 'control' && r.kind !== c.kind) return false;
    if (r.href && normalizeHref(r.href, baseOrigin) !== c.outcome.href) return false;
    if (r.action && normalizeHref(r.action, baseOrigin) !== c.outcome.action) return false;
    if (r.label && normText(r.label) !== c.label) return false;
    return !!(r.href || r.action || r.label);
  });
}

function applyRenames(exp: ExpectedTask, renames: IntentRename[], baseOrigin?: string): void {
  for (const r of renames) {
    if (r.from && r.to && normText(r.from) === exp.label) exp.aliases.push(normText(r.to));
    if (r.fromHref && r.toHref && normalizeHref(r.fromHref, baseOrigin) === exp.outcome.href) {
      const to = normalizeHref(r.toHref, baseOrigin);
      if (to) exp.altHrefs.push(to);
    }
    if (r.fromAction && r.toAction && normalizeHref(r.fromAction, baseOrigin) === exp.outcome.action) {
      const to = normalizeHref(r.toAction, baseOrigin);
      if (to) exp.altActions.push(to);
    }
  }
}

function buildExpectedTasks(before: PageSnapshot | null, intent: IntentManifest | null): ExpectedTask[] {
  const renames = intent?.renames ?? [];
  const retired = intent?.retired ?? [];
  const baseOrigin = before?.pageOrigin;
  const tasks: ExpectedTask[] = [];
  const consumedBefore = new Set<number>();

  if (intent?.tasks?.length) {
    const beforeControls = before?.controls.filter((c) => c.operational) ?? [];
    for (const t of intent.tasks) {
      const count = t.minCount ?? 1;
      const label = normText(t.label ?? '');
      const aliases = (t.aliases ?? []).map(normText).filter(Boolean);
      const href = normalizeHref(t.href, baseOrigin);
      const action = normalizeHref(t.action, baseOrigin);
      const matchingAnchors = beforeControls.filter((c) =>
        !consumedBefore.has(c.index) && (
          (href && c.outcome.href === href)
          || (action && c.outcome.action === action && (!t.kind || t.kind === 'control' || t.kind === c.kind))
          || (label && c.label === label && (!t.kind || t.kind === 'control' || t.kind === c.kind))
        ),
      );
      for (let k = 0; k < count; k++) {
        const anchor = matchingAnchors[k] ?? matchingAnchors[0];
        if (anchor && k < matchingAnchors.length) consumedBefore.add(anchor.index);
        const kind = t.kind ?? anchor?.kind ?? 'control';
        const exp: ExpectedTask = {
          id: count > 1 ? `${t.id}#${k + 1}` : t.id,
          kind,
          label: label || anchor?.label || '',
          rawLabel: t.label ?? anchor?.rawLabel ?? t.id,
          aliases: [...aliases],
          landmark: t.landmark?.toLowerCase() ?? anchor?.landmark ?? '',
          context: anchor?.context ?? '',
          outcome: {
            href: href ?? (kind === 'nav-link' || kind === 'link' ? anchor?.outcome.href : undefined),
            action: action ?? (kind === 'form' || kind === 'submit' ? anchor?.outcome.action : undefined),
            method: t.method?.toLowerCase() ?? anchor?.outcome.method,
            fields: t.fields ? t.fields.map((f) => f.trim().toLowerCase()).sort() : (kind === 'form' ? anchor?.outcome.fields : undefined),
            target: t.outcome ? normText(t.outcome) : anchor?.outcome.target,
            explicitWire: anchor?.outcome.explicitWire,
          },
          altHrefs: [], altActions: [], sourceLine: anchor?.line ?? 1,
        };
        applyRenames(exp, renames, baseOrigin);
        tasks.push(exp);
      }
    }
    if (!intent.strictBefore || !before) return tasks;
  }

  if (before) {
    for (const c of before.controls) {
      if (!c.operational || consumedBefore.has(c.index) || isRetired(c, retired, baseOrigin)) continue;
      const exp: ExpectedTask = {
        id: `${c.kind}:${c.rawLabel || c.outcome.href || c.outcome.action || c.index}`,
        kind: c.kind, label: c.label, rawLabel: c.rawLabel, aliases: [],
        landmark: c.landmark, context: c.context, outcome: { ...c.outcome },
        altHrefs: [], altActions: [], sourceLine: c.line,
      };
      applyRenames(exp, renames, baseOrigin);
      tasks.push(exp);
    }
  }
  return tasks;
}

function fieldMatches(want: string, haveFields: string[]): boolean {
  if (haveFields.includes(want)) return true;
  const syns = FIELD_SYNONYMS[want] ?? [];
  if (syns.some((s) => haveFields.includes(s))) return true;
  return haveFields.some((h) => h.includes(want) || want.includes(h));
}

function labelSimilarity(exp: ExpectedTask, act: ControlRecord): number {
  const candidates = [exp.label, ...exp.aliases].filter(Boolean);
  if (!candidates.length || !act.label) return 0;
  for (const c of candidates) if (act.label === c) return 50;
  for (const c of candidates) {
    if (act.label.startsWith(c + ' ') || c.startsWith(act.label + ' ')) return 35;
    if (c.length >= 4 && (act.label.includes(c) || c.includes(act.label))) return 28;
  }
  const actWords = new Set(act.label.split(/\s+/).filter((w) => w.length >= 3));
  for (const c of candidates) {
    const expWords = c.split(/\s+/).filter((w) => w.length >= 3);
    if (!expWords.length) continue;
    const hit = expWords.filter((w) => actWords.has(w)).length;
    if (hit > 0 && hit / Math.max(expWords.length, actWords.size) >= 0.5) return 24;
  }
  return 0;
}

function kindsCompatible(expKind: ExpectedTask['kind'], actKind: ControlKind, exp: ExpectedTask, act: ControlRecord): boolean {
  if (expKind === 'control') return actKind !== 'form';
  if (expKind === actKind) return true;
  if ((expKind === 'nav-link' || expKind === 'link') && (actKind === 'nav-link' || actKind === 'link')) return true;
  if (expKind === 'button' && actKind === 'submit') return true;
  if (expKind === 'submit' && actKind === 'button') return !!(act.outcome.handler || act.outcome.action);
  if (expKind === 'button' && (actKind === 'link' || actKind === 'nav-link')) return !exp.outcome.action && !!act.outcome.href;
  if ((expKind === 'link' || expKind === 'nav-link') && actKind === 'button') return !exp.outcome.href && !!act.outcome.handler;
  return false;
}

function outcomeCheck(exp: ExpectedTask, act: ControlRecord): { ok: boolean; bonus: number; reason?: string } {
  let bonus = 0;
  const hrefs = [exp.outcome.href, ...exp.altHrefs].filter((x): x is string => !!x);
  if (hrefs.length) {
    if (!act.outcome.href) return { ok: false, bonus: 0, reason: `missing destination ${redactUrl(hrefs[0])}` };
    if (!hrefs.includes(act.outcome.href)) return { ok: false, bonus: 0, reason: `destination changed from ${redactUrl(hrefs[0])} to ${redactUrl(act.outcome.href)}` };
    bonus += 60;
  }
  const actions = [exp.outcome.action, ...exp.altActions].filter((x): x is string => !!x);
  if (actions.length) {
    if (act.outcome.action && !actions.includes(act.outcome.action)) {
      return { ok: false, bonus: 0, reason: `form action changed from ${redactUrl(actions[0])} to ${redactUrl(act.outcome.action)}` };
    }
    if (!act.outcome.action && !act.outcome.handler) {
      return { ok: false, bonus: 0, reason: `lost form action ${redactUrl(actions[0])}` };
    }
    if (act.outcome.action && actions.includes(act.outcome.action)) bonus += 60;
  }
  if ((exp.kind === 'form' || exp.kind === 'submit') && exp.outcome.method === 'post' && act.outcome.method === 'get' && !act.outcome.handler) {
    return { ok: false, bonus: 0, reason: `${exp.kind} method downgraded from POST to GET` };
  }
  if (exp.kind === 'form' && exp.outcome.fields?.length) {
    const have = act.outcome.fields ?? [];
    const missing = exp.outcome.fields.filter((f) => !fieldMatches(f, have));
    if (missing.length) return { ok: false, bonus: 0, reason: `form missing field(s): ${missing.join(', ')}` };
    bonus += 30;
  }
  if (exp.outcome.entityKey && act.outcome.entityKey && exp.outcome.entityKey !== act.outcome.entityKey) {
    return { ok: false, bonus: 0, reason: `targets item ${act.outcome.entityKey} instead of ${exp.outcome.entityKey}` };
  }
  if (exp.outcome.entityKey && act.outcome.entityKey && exp.outcome.entityKey === act.outcome.entityKey) bonus += 40;
  if (exp.outcome.nameValue && act.outcome.nameValue && exp.outcome.nameValue !== act.outcome.nameValue) {
    if (exp.outcome.nameValue.split('=')[0] === act.outcome.nameValue.split('=')[0]) {
      return { ok: false, bonus: 0, reason: `button value changed (${exp.outcome.nameValue} -> ${act.outcome.nameValue})` };
    }
  }
  if (exp.kind === 'button' && exp.outcome.explicitWire && !act.outcome.explicitWire && !act.outcome.href) {
    return { ok: false, bonus: 0, reason: 'button lost its wired click/target outcome' };
  }
  if (exp.outcome.target && act.outcome.target && exp.outcome.target === act.outcome.target) bonus += 35;
  if (exp.outcome.stableId && act.outcome.stableId && exp.outcome.stableId === act.outcome.stableId) bonus += 35;
  if (exp.kind === 'input' && exp.outcome.stableId && act.outcome.stableId && fieldMatches(exp.outcome.stableId, [act.outcome.stableId])) bonus += 30;
  return { ok: true, bonus };
}

function matchScore(exp: ExpectedTask, act: ControlRecord): number {
  if (!act.operational) return 0;
  if (!kindsCompatible(exp.kind, act.kind, exp, act)) return 0;
  const out = outcomeCheck(exp, act);
  if (!out.ok) return 0;
  const lbl = labelSimilarity(exp, act);
  if (out.bonus === 0 && lbl === 0) return 0;
  let score = out.bonus + lbl;
  if (exp.context && act.context && (exp.context === act.context || act.context.includes(exp.context) || exp.context.includes(act.context))) score += 25;
  if (exp.landmark && act.landmark && exp.landmark === act.landmark) score += 8;
  return score;
}

/** Exact maximum-cardinality, maximum-weight 1-to-1 bipartite matching (SPFA). */
export function solveBipartiteMatching(weights: number[][]): Map<number, number> {
  const n = weights.length;
  const m = n > 0 ? weights[0].length : 0;
  const match = new Map<number, number>();
  if (n === 0 || m === 0) return match;

  const S = 0, T = n + m + 1, totalNodes = T + 1, BIG = 1_000_000;
  interface Edge { to: number; rev: number; cap: number; cost: number }
  const g: Edge[][] = Array.from({ length: totalNodes }, () => []);
  const addEdge = (u: number, v: number, cap: number, cost: number) => {
    g[u].push({ to: v, rev: g[v].length, cap, cost });
    g[v].push({ to: u, rev: g[u].length - 1, cap: 0, cost: -cost });
  };
  for (let i = 0; i < n; i++) addEdge(S, 1 + i, 1, 0);
  for (let j = 0; j < m; j++) addEdge(1 + n + j, T, 1, 0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) if (weights[i][j] > 0) addEdge(1 + i, 1 + n + j, 1, -(BIG + weights[i][j]));
  }

  for (;;) {
    const dist = new Array<number>(totalNodes).fill(Infinity);
    const prevNode = new Array<number>(totalNodes).fill(-1);
    const prevEdge = new Array<number>(totalNodes).fill(-1);
    const inQ = new Array<boolean>(totalNodes).fill(false);
    const queue: number[] = [S];
    dist[S] = 0;
    inQ[S] = true;
    for (let qh = 0; qh < queue.length; qh++) {
      const u = queue[qh];
      inQ[u] = false;
      for (let ei = 0; ei < g[u].length; ei++) {
        const e = g[u][ei];
        if (e.cap > 0 && dist[u] + e.cost < dist[e.to]) {
          dist[e.to] = dist[u] + e.cost;
          prevNode[e.to] = u;
          prevEdge[e.to] = ei;
          if (!inQ[e.to]) { inQ[e.to] = true; queue.push(e.to); }
        }
      }
    }
    if (dist[T] >= 0 || !Number.isFinite(dist[T])) break;
    for (let v = T; v !== S; v = prevNode[v]) {
      const u = prevNode[v], e = g[u][prevEdge[v]];
      e.cap -= 1;
      g[v][e.rev].cap += 1;
    }
  }

  for (let i = 0; i < n; i++) {
    for (const e of g[1 + i]) if (e.to >= 1 + n && e.to <= n + m && e.cap === 0) { match.set(i, e.to - 1 - n); break; }
  }
  return match;
}

function diagnoseUnmatched(exp: ExpectedTask, actual: ControlRecord[], usedRight: Set<number>): { broken: boolean; line: number; detail: string } {
  const lbl = exp.rawLabel ? `"${exp.rawLabel}"` : exp.id;
  const extra = exp.outcome.href ? ` (${redactUrl(exp.outcome.href)})`
    : exp.outcome.action ? ` (action ${redactUrl(exp.outcome.action)})`
    : exp.context ? ` (${exp.context})`
    : '';
  const desc = `${exp.kind} ${lbl}${extra}`;
  for (let j = 0; j < actual.length; j++) {
    if (usedRight.has(j)) continue;
    const act = actual[j];
    const lblHit = labelSimilarity(exp, act) > 0;
    const outHit = (exp.outcome.href && act.outcome.href === exp.outcome.href)
      || (exp.outcome.action && act.outcome.action === exp.outcome.action);
    if (!lblHit && !outHit) continue;
    if (!act.operational) return { broken: true, line: act.line, detail: `${desc} is broken: ${act.brokenReason ?? 'not operational'}` };
    const check = outcomeCheck(exp, act);
    if (!check.ok && check.reason) return { broken: true, line: act.line, detail: `${desc} outcome broke: ${check.reason}` };
    if (!kindsCompatible(exp.kind, act.kind, exp, act)) return { broken: true, line: act.line, detail: `${desc} degraded from ${exp.kind} to ${act.kind}` };
  }
  return { broken: false, line: exp.sourceLine, detail: `dropped ${desc} from redesign` };
}

/** Compare baseline and/or pre-frozen intent tasks against a redesigned page snapshot. */
export function compareKept(
  before: PageSnapshot | null,
  after: PageSnapshot,
  intent: IntentManifest | null = null,
  cwd = process.cwd(),
  renderStatus = 'skipped: static',
): KeptOutcome {
  const afterFile = safeSource(after.source, cwd);
  const beforeSafe = before ? safeSource(before.source) : undefined;
  const afterSafe = safeSource(after.source);
  const mkInconclusive = (reason: string): KeptOutcome => ({
    status: 'inconclusive', reason: safeField(reason), matched: 0, total: 0, missing: 0, broken: 0,
    beforeSource: beforeSafe, afterSource: afterSafe,
    findings: [], summary: summarize([], renderStatus), exitCode: 3, renderStatus,
  });

  if (before) {
    const beforeIssue = checkHydration(before, 'before');
    if (beforeIssue) return mkInconclusive(beforeIssue);
  }
  const afterIssue = checkHydration(after, 'after');
  if (afterIssue) return mkInconclusive(afterIssue);

  const expected = buildExpectedTasks(before, intent);
  if (expected.length === 0) return mkInconclusive('no interactive tasks or controls found in baseline or intent manifest');

  const weights = expected.map((exp) => after.controls.map((act) => matchScore(exp, act)));
  const assignment = solveBipartiteMatching(weights);
  const usedRight = new Set<number>(assignment.values());

  let missing = 0, broken = 0;
  const findings: Finding[] = [];
  for (let i = 0; i < expected.length; i++) {
    if (assignment.has(i)) continue;
    const diag = diagnoseUnmatched(expected[i], after.controls, usedRight);
    if (diag.broken) broken++;
    else missing++;
    findings.push({
      rule: 'redesign-task-dropped', tier: 'blocks', grade: 'blocks',
      file: afterFile, line: diag.line, evidence: safeField(diag.detail),
      fix: 'restore the working control and its outcome, or record an intentional retirement in --intent <intent.json>',
      source: renderStatus === 'ran' ? 'render' : 'static',
    });
  }

  const summary = summarize(findings, renderStatus);
  return {
    status: findings.length === 0 ? 'pass' : 'fail',
    matched: assignment.size, total: expected.length, missing, broken,
    beforeSource: beforeSafe, afterSource: afterSafe,
    findings, summary, exitCode: findings.length === 0 ? 0 : 2, renderStatus,
  };
}

const isHttpUrl = (s: string): boolean => /^https?:\/\//i.test(s);

function resolvePageTarget(target: string, cwd: string): string {
  if (isHttpUrl(target)) return target;
  const full = path.resolve(cwd, target);
  if (!fs.existsSync(full)) throw new Error(`cannot read ${target}: file not found`);
  if (!fs.statSync(full).isDirectory()) return full;
  const files = collectFiles([full], () => {});
  const htmlFiles = files.filter((f) => /\.html?$/i.test(f));
  const pool = htmlFiles.length ? htmlFiles : files;
  if (pool.length === 0) throw new Error(`no page or component file found under ${target}`);
  if (pool.length === 1) return pool[0];
  const index = pool.find((f) => /^index\.html?$/i.test(path.basename(f)) && path.dirname(f) === full);
  if (index) return index;
  throw new Error(`directory ${target} holds ${pool.length} pages; pass the specific page file to compare`);
}

async function captureDomSnapshot(
  target: string,
  run: (spec: RenderSpec) => Promise<EngineResult>,
  waitFor?: string,
): Promise<PageSnapshot> {
  const file = isHttpUrl(target) ? target : path.resolve(target);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-design-kept-'));
  const outFile = path.join(tmpDir, 'kept.json');
  try {
    const steps: RenderStep[] = [
      { kind: 'eval', expression: installScript(), width: 1440, height: 900, deviceScaleFactor: 1, mobile: false, maxInline: 10 },
      { kind: 'eval', expression: probeScript('P.setup(P)'), width: 1440, height: 900, deviceScaleFactor: 1, mobile: false, maxInline: 20_000 },
      { kind: 'eval', expression: probeScript('P.kept(P)'), width: 1440, height: 900, deviceScaleFactor: 1, mobile: false, out: outFile },
    ];
    const spec: RenderSpec = { file, steps, timeoutMs: 90_000 };
    if (waitFor) spec.waitFor = { expression: composedWaitExpression(waitFor, null), timeoutMs: 15_000 };
    const res = await run(spec);
    if (!res.ok) {
      if (!res.engine && res.error?.startsWith(NO_BROWSER)) throw new MidRunNoBrowserError(res.error);
      throw new Error(`render failed for ${redactUrl(target)}: ${redactText(res.error ?? 'unknown error')}`);
    }
    const raw = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : res.evals[2];
    if (!raw) throw new Error(`kept snapshot probe returned no data for ${redactUrl(target)}`);
    const parsed = JSON.parse(raw) as PageSnapshot | { error: string };
    if ('error' in parsed) throw new Error(`kept snapshot probe error on ${redactUrl(target)}: ${redactText(parsed.error)}`);
    const pageOrigin = originOf(target) ?? originOf(parsed.pageOrigin ?? parsed.source);
    const normalizedControls = (parsed.controls ?? []).map((c, index) => ({
      ...c, index,
      outcome: {
        ...c.outcome,
        href: c.outcome.href ? (normalizeHref(c.outcome.href, pageOrigin) ?? undefined) : undefined,
        action: c.outcome.action ? (normalizeHref(c.outcome.action, pageOrigin) ?? undefined) : undefined,
      },
    }));
    return { ...parsed, source: target, pageOrigin, controls: normalizedControls };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

class MidRunNoBrowserError extends Error {}

/** Run the end-to-end redesign-kept check over one local page or live rendered URL. */
export async function runKeptCheck(opts: KeptCheckOptions): Promise<KeptOutcome> {
  const cwd = opts.cwd ?? process.cwd();
  const totalAfter = opts.afterPaths.length + (opts.afterUrls?.length ?? 0);
  if (totalAfter === 0) throw new Error('redesign-kept check requires an after page path or --url');
  if (totalAfter > 1) throw new Error('--before/--kept compares one page at a time; pass a single file or --url');
  const intent = opts.intentFile ? parseIntentManifest(fs.readFileSync(path.resolve(cwd, opts.intentFile), 'utf8'), opts.intentFile) : null;
  const afterTarget = opts.afterUrls?.[0] ?? resolvePageTarget(opts.afterPaths[0], cwd);
  const beforeTarget = opts.before ? resolvePageTarget(opts.before, cwd) : null;
  if (!beforeTarget && !intent?.tasks?.length) {
    throw new Error('--kept requires --before <path-or-url> or an --intent <intent.json> with tasks');
  }

  const needsBrowser = !!(opts.render || opts.waitFor || isHttpUrl(afterTarget) || (beforeTarget && isHttpUrl(beforeTarget)));
  if (needsBrowser) {
    const noBrowserOutcome = (error: string): KeptOutcome => {
      const skipped = `skipped: ${oneLine(redactText(error))}`;
      return {
        status: 'inconclusive', reason: safeField(`no browser available (${error})`),
        matched: 0, total: 0, missing: 0, broken: 0,
        beforeSource: beforeTarget ? safeSource(beforeTarget) : undefined, afterSource: safeSource(afterTarget),
        findings: [], summary: summarize([], skipped), exitCode: 3, renderStatus: skipped,
      };
    };
    let run = opts.run;
    if (!run) {
      const choice = (opts.engine ?? pickEngine)();
      if (!choice.engine) return noBrowserOutcome(choice.error);
      run = (spec) => (choice.engine === 'browse' ? renderWithBrowse(spec, choice.bin) : render(spec));
    }
    try {
      const beforeSnap = beforeTarget ? await captureDomSnapshot(beforeTarget, run, opts.waitFor) : null;
      const afterSnap = await captureDomSnapshot(afterTarget, run, opts.waitFor);
      return compareKept(beforeSnap, afterSnap, intent, cwd, 'ran');
    } catch (e) {
      if (e instanceof MidRunNoBrowserError) return noBrowserOutcome(e.message);
      throw e;
    }
  }

  const beforeSnap = beforeTarget ? extractStaticSnapshot(beforeTarget, fs.readFileSync(beforeTarget, 'utf8')) : null;
  const afterSnap = extractStaticSnapshot(afterTarget, fs.readFileSync(afterTarget, 'utf8'));
  return compareKept(beforeSnap, afterSnap, intent, cwd, 'skipped: not requested');
}

export function formatKeptLine(res: KeptOutcome): string {
  const base = `LINT_KEPT: status=${res.status} matched=${res.matched}/${res.total} missing=${res.missing} broken=${res.broken}`;
  return res.reason ? `${base} reason=${safeField(res.reason)}` : base;
}

export function formatKeptResult(res: KeptOutcome): string {
  return [...res.findings.map(formatFinding), formatKeptLine(res), formatSummary(res.summary)].join('\n');
}
