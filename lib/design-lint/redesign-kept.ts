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
import * as path from 'node:path';
import { pickEngine, render, renderWithBrowse, type RenderResult as EngineResult, type RenderSpec, type RenderStep } from '../aside-render';
import {
  checkHydration, extractStaticSnapshot, normalizeHref, normText,
  type ControlKind, type ControlOutcome, type ControlRecord, type PageSnapshot,
} from './redesign-extract';
import { installScript, probeScript } from './render-probe';
import type { RenderOptions } from './render';
import { formatFinding, formatSummary, oneLine, relPath, summarize, type Finding, type Summary } from './report';
import { collectFiles } from './static';

export { checkHydration, extractStaticSnapshot, normalizeHref, type ControlKind, type ControlOutcome, type ControlRecord, type PageSnapshot };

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
  render?: boolean;
  cwd?: string;
  engine?: RenderOptions['engine'];
  run?: RenderOptions['run'];
}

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

/** Parse and validate an optional pre-frozen intent.json manifest. */
export function parseIntentManifest(raw: string, file: string): IntentManifest {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (e) {
    throw new Error(`--intent ${file} is not valid JSON: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`--intent ${file} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.tasks !== undefined && !Array.isArray(obj.tasks)) throw new Error(`--intent ${file}: tasks must be an array`);
  if (obj.retired !== undefined && !Array.isArray(obj.retired)) throw new Error(`--intent ${file}: retired must be an array`);
  if (obj.renames !== undefined && !Array.isArray(obj.renames)) throw new Error(`--intent ${file}: renames must be an array`);
  return obj as IntentManifest;
}

function isRetired(c: ControlRecord, retired: IntentRetired[]): boolean {
  return retired.some((r) => {
    if (r.kind && r.kind !== 'control' && r.kind !== c.kind) return false;
    if (r.href && normalizeHref(r.href) !== c.outcome.href) return false;
    if (r.action && normalizeHref(r.action) !== c.outcome.action) return false;
    if (r.label && normText(r.label) !== c.label) return false;
    return !!(r.href || r.action || r.label);
  });
}

function applyRenames(exp: ExpectedTask, renames: IntentRename[]): void {
  for (const r of renames) {
    if (r.from && r.to && normText(r.from) === exp.label) exp.aliases.push(normText(r.to));
    if (r.fromHref && r.toHref && normalizeHref(r.fromHref) === exp.outcome.href) {
      const to = normalizeHref(r.toHref);
      if (to) exp.altHrefs.push(to);
    }
    if (r.fromAction && r.toAction && normalizeHref(r.fromAction) === exp.outcome.action) {
      const to = normalizeHref(r.toAction);
      if (to) exp.altActions.push(to);
    }
  }
}

function buildExpectedTasks(before: PageSnapshot | null, intent: IntentManifest | null): ExpectedTask[] {
  const renames = intent?.renames ?? [];
  const retired = intent?.retired ?? [];
  const tasks: ExpectedTask[] = [];

  if (intent?.tasks?.length) {
    const beforeControls = before?.controls.filter((c) => c.operational) ?? [];
    for (const t of intent.tasks) {
      const count = Math.max(1, Math.floor(t.minCount ?? 1));
      const label = normText(t.label ?? '');
      const aliases = (t.aliases ?? []).map(normText).filter(Boolean);
      const href = normalizeHref(t.href);
      const action = normalizeHref(t.action);
      const anchor = beforeControls.find((c) =>
        (href && c.outcome.href === href)
        || (action && c.outcome.action === action)
        || (label && c.label === label && (!t.kind || t.kind === 'control' || t.kind === c.kind)),
      );
      for (let k = 0; k < count; k++) {
        const exp: ExpectedTask = {
          id: count > 1 ? `${t.id}#${k + 1}` : t.id,
          kind: t.kind ?? anchor?.kind ?? 'control',
          label: label || anchor?.label || '',
          rawLabel: t.label ?? anchor?.rawLabel ?? t.id,
          aliases: [...aliases],
          landmark: t.landmark?.toLowerCase() ?? anchor?.landmark ?? '',
          context: anchor?.context ?? '',
          outcome: {
            href: href ?? (t.kind === 'nav-link' || t.kind === 'link' ? anchor?.outcome.href : undefined),
            action: action ?? (t.kind === 'form' || t.kind === 'submit' ? anchor?.outcome.action : undefined),
            method: t.method?.toLowerCase() ?? anchor?.outcome.method,
            fields: t.fields ? t.fields.map((f) => f.trim().toLowerCase()).sort() : (t.kind === 'form' ? anchor?.outcome.fields : undefined),
            target: t.outcome ? normText(t.outcome) : anchor?.outcome.target,
            explicitWire: anchor?.outcome.explicitWire,
          },
          altHrefs: [], altActions: [], sourceLine: anchor?.line ?? 1,
        };
        applyRenames(exp, renames);
        tasks.push(exp);
      }
    }
    if (!intent.strictBefore || !before) return tasks;
  }

  if (before) {
    for (const c of before.controls) {
      if (!c.operational || isRetired(c, retired)) continue;
      if (intent?.tasks?.length && tasks.some((e) => (e.outcome.href && e.outcome.href === c.outcome.href) || (e.outcome.action && e.outcome.action === c.outcome.action && e.kind === c.kind))) continue;
      const exp: ExpectedTask = {
        id: `${c.kind}:${c.rawLabel || c.outcome.href || c.outcome.action || c.index}`,
        kind: c.kind, label: c.label, rawLabel: c.rawLabel, aliases: [],
        landmark: c.landmark, context: c.context, outcome: { ...c.outcome },
        altHrefs: [], altActions: [], sourceLine: c.line,
      };
      applyRenames(exp, renames);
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
    if (!act.outcome.href) return { ok: false, bonus: 0, reason: `missing destination ${hrefs[0]}` };
    if (!hrefs.includes(act.outcome.href)) return { ok: false, bonus: 0, reason: `destination changed from ${hrefs[0]} to ${act.outcome.href}` };
    bonus += 60;
  }
  const actions = [exp.outcome.action, ...exp.altActions].filter((x): x is string => !!x);
  if (actions.length) {
    if (act.outcome.action && !actions.includes(act.outcome.action)) {
      return { ok: false, bonus: 0, reason: `form action changed from ${actions[0]} to ${act.outcome.action}` };
    }
    if (!act.outcome.action && !act.outcome.handler) {
      return { ok: false, bonus: 0, reason: `lost form action ${actions[0]}` };
    }
    if (act.outcome.action && actions.includes(act.outcome.action)) bonus += 60;
  }
  if (exp.kind === 'form' && exp.outcome.method === 'post' && act.outcome.method === 'get' && !act.outcome.handler) {
    return { ok: false, bonus: 0, reason: 'form method downgraded from POST to GET' };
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
  if (exp.kind === 'button' && exp.outcome.explicitWire && !act.outcome.explicitWire && !act.outcome.href && !act.outcome.stableId) {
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

/**
 * Exact maximum-cardinality, maximum-weight 1-to-1 bipartite matching via
 * successive shortest augmenting paths (SPFA). Guarantees every surviving
 * control covers at most one expected task.
 */
export function solveBipartiteMatching(weights: number[][]): Map<number, number> {
  const n = weights.length;
  const m = n > 0 ? weights[0].length : 0;
  const match = new Map<number, number>();
  if (n === 0 || m === 0) return match;

  const S = 0;
  const T = n + m + 1;
  const totalNodes = T + 1;
  const BIG = 1_000_000;
  interface Edge { to: number; rev: number; cap: number; cost: number }
  const g: Edge[][] = Array.from({ length: totalNodes }, () => []);
  const addEdge = (u: number, v: number, cap: number, cost: number) => {
    g[u].push({ to: v, rev: g[v].length, cap, cost });
    g[v].push({ to: u, rev: g[u].length - 1, cap: 0, cost: -cost });
  };
  for (let i = 0; i < n; i++) addEdge(S, 1 + i, 1, 0);
  for (let j = 0; j < m; j++) addEdge(1 + n + j, T, 1, 0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const w = weights[i][j];
      if (w > 0) addEdge(1 + i, 1 + n + j, 1, -(BIG + w));
    }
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
      const u = prevNode[v];
      const e = g[u][prevEdge[v]];
      e.cap -= 1;
      g[v][e.rev].cap += 1;
    }
  }

  for (let i = 0; i < n; i++) {
    for (const e of g[1 + i]) {
      if (e.to >= 1 + n && e.to <= n + m && e.cap === 0) { match.set(i, e.to - 1 - n); break; }
    }
  }
  return match;
}

function diagnoseUnmatched(exp: ExpectedTask, actual: ControlRecord[], usedRight: Set<number>): { broken: boolean; line: number; detail: string } {
  const lbl = exp.rawLabel ? `"${exp.rawLabel}"` : exp.id;
  const extra = exp.outcome.href ? ` (${exp.outcome.href})`
    : exp.outcome.action ? ` (action ${exp.outcome.action})`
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
  const afterFile = oneLine(relPath(after.source, cwd));
  const mkInconclusive = (reason: string): KeptOutcome => ({
    status: 'inconclusive', reason, matched: 0, total: 0, missing: 0, broken: 0,
    beforeSource: before?.source, afterSource: after.source,
    findings: [], summary: summarize([], renderStatus), exitCode: 3, renderStatus,
  });

  if (before) {
    const beforeIssue = checkHydration(before, 'before');
    if (beforeIssue) return mkInconclusive(beforeIssue);
  }
  const afterIssue = checkHydration(after, 'after');
  if (afterIssue) return mkInconclusive(afterIssue);

  const expected = buildExpectedTasks(before, intent);
  if (expected.length === 0) {
    return mkInconclusive('no interactive tasks or controls found in baseline or intent manifest');
  }

  const weights = expected.map((exp) => after.controls.map((act) => matchScore(exp, act)));
  const assignment = solveBipartiteMatching(weights);
  const usedRight = new Set<number>(assignment.values());

  let missing = 0;
  let broken = 0;
  const findings: Finding[] = [];
  for (let i = 0; i < expected.length; i++) {
    if (assignment.has(i)) continue;
    const diag = diagnoseUnmatched(expected[i], after.controls, usedRight);
    if (diag.broken) broken++;
    else missing++;
    findings.push({
      rule: 'redesign-task-dropped', tier: 'blocks', grade: 'blocks',
      file: afterFile, line: diag.line, evidence: oneLine(diag.detail),
      fix: 'restore the working control and its outcome, or record an intentional retirement in --intent <intent.json>',
      source: renderStatus === 'ran' ? 'render' : 'static',
    });
  }

  const summary = summarize(findings, renderStatus);
  return {
    status: findings.length === 0 ? 'pass' : 'fail',
    matched: assignment.size, total: expected.length, missing, broken,
    beforeSource: before?.source, afterSource: after.source,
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
  const html = files.find((f) => /\.html?$/i.test(f));
  if (html) return html;
  if (files.length) return files[0];
  throw new Error(`no page or component file found under ${target}`);
}

async function captureDomSnapshot(target: string, run: (spec: RenderSpec) => Promise<EngineResult>): Promise<PageSnapshot> {
  const file = isHttpUrl(target) ? target : path.resolve(target);
  const steps: RenderStep[] = [
    { kind: 'eval', expression: installScript(), width: 1440, height: 900, deviceScaleFactor: 1, mobile: false, maxInline: 10 },
    { kind: 'eval', expression: probeScript('P.setup(P)'), width: 1440, height: 900, deviceScaleFactor: 1, mobile: false, maxInline: 20_000 },
    { kind: 'eval', expression: probeScript('P.kept(P)'), width: 1440, height: 900, deviceScaleFactor: 1, mobile: false, maxInline: 400_000 },
  ];
  const res = await run({ file, steps, timeoutMs: 90_000 });
  if (!res.ok) throw new Error(`render failed for ${target}: ${res.error ?? 'unknown error'}`);
  const raw = res.evals[2];
  if (!raw) throw new Error(`kept snapshot probe returned no data for ${target}`);
  const parsed = JSON.parse(raw) as PageSnapshot | { error: string };
  if ('error' in parsed) throw new Error(`kept snapshot probe error on ${target}: ${parsed.error}`);
  const normalizedControls = (parsed.controls ?? []).map((c, index) => ({
    ...c, index,
    outcome: {
      ...c.outcome,
      href: c.outcome.href ? (normalizeHref(c.outcome.href) ?? undefined) : undefined,
      action: c.outcome.action ? (normalizeHref(c.outcome.action) ?? undefined) : undefined,
    },
  }));
  return { ...parsed, source: target, controls: normalizedControls };
}

/** Run the end-to-end redesign-kept check over local files or live rendered URLs. */
export async function runKeptCheck(opts: KeptCheckOptions): Promise<KeptOutcome> {
  const cwd = opts.cwd ?? process.cwd();
  const intent = opts.intentFile ? parseIntentManifest(fs.readFileSync(path.resolve(cwd, opts.intentFile), 'utf8'), opts.intentFile) : null;
  const afterTarget = opts.afterUrls?.[0] ?? (opts.afterPaths[0] ? resolvePageTarget(opts.afterPaths[0], cwd) : null);
  if (!afterTarget) throw new Error('redesign-kept check requires an after page path or --url');
  const beforeTarget = opts.before ? resolvePageTarget(opts.before, cwd) : null;
  if (!beforeTarget && !intent?.tasks?.length) {
    throw new Error('--kept requires --before <path-or-url> or an --intent <intent.json> with tasks');
  }

  const needsBrowser = !!(opts.render || isHttpUrl(afterTarget) || (beforeTarget && isHttpUrl(beforeTarget)));
  if (needsBrowser) {
    let run = opts.run;
    if (!run) {
      const choice = (opts.engine ?? pickEngine)();
      if (!choice.engine) {
        return {
          status: 'inconclusive', reason: `no browser available (${choice.error})`,
          matched: 0, total: 0, missing: 0, broken: 0,
          beforeSource: beforeTarget ?? undefined, afterSource: afterTarget,
          findings: [], summary: summarize([], `skipped: ${choice.error}`), exitCode: 3, renderStatus: `skipped: ${choice.error}`,
        };
      }
      run = (spec) => (choice.engine === 'browse' ? renderWithBrowse(spec, choice.bin) : render(spec));
    }
    const beforeSnap = beforeTarget ? await captureDomSnapshot(beforeTarget, run) : null;
    const afterSnap = await captureDomSnapshot(afterTarget, run);
    return compareKept(beforeSnap, afterSnap, intent, cwd, 'ran');
  }

  const beforeSnap = beforeTarget ? extractStaticSnapshot(beforeTarget, fs.readFileSync(beforeTarget, 'utf8')) : null;
  const afterSnap = extractStaticSnapshot(afterTarget, fs.readFileSync(afterTarget, 'utf8'));
  return compareKept(beforeSnap, afterSnap, intent, cwd, 'skipped: not requested');
}

export function formatKeptLine(res: KeptOutcome): string {
  const base = `LINT_KEPT: status=${res.status} matched=${res.matched}/${res.total} missing=${res.missing} broken=${res.broken}`;
  return res.reason ? `${base} reason=${oneLine(res.reason)}` : base;
}

export function formatKeptResult(res: KeptOutcome): string {
  return [...res.findings.map(formatFinding), formatKeptLine(res), formatSummary(res.summary)].join('\n');
}
