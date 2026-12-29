import * as crypto from 'node:crypto';
import { classifyRunnerLabel } from './pricing';
import type { RunsOnClassification } from './types';

export const MAX_WORKFLOW_BYTES = 512 * 1024;
export const MAX_YAML_NODES = 20_000;
export const MAX_YAML_DEPTH = 32;
export const MAX_YAML_ANCHORS = 64;
export const MAX_YAML_ALIASES = 128;

export interface WorkflowStep {
  index: number;
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  if?: string;
  timeoutMinutes?: number | string;
  stableId: string;
  line?: number;
}

export interface WorkflowJobMatrix {
  keys: string[];
  isDynamicExpr: boolean;
  rawExpr?: string;
  hasExplicitShardAxis: boolean;
  maxCombos: number | null;
}

export interface WorkflowJob {
  id: string;
  name?: string;
  uses?: string;
  if?: string;
  needs: string[];
  needsLine?: number;
  env?: Record<string, unknown>;
  strategyRaw?: unknown;
  maxParallel?: number;
  matrix?: WorkflowJobMatrix;
  continueOnError?: boolean | string;
  runsOnRaw: unknown;
  /** The job's parsed YAML mapping, for checks that must see every field (container, services, outputs). */
  raw: Record<string, unknown>;
  runsOn: RunsOnClassification;
  timeoutMinutes?: number | string;
  concurrency?: { group?: string; cancelInProgress?: boolean | string };
  environment?: string;
  steps: WorkflowStep[];
  line?: number;
  runsOnLine?: number;
}

export interface ParsedWorkflow {
  file: string;
  name?: string;
  rawText: string;
  triggers: Record<string, unknown>;
  triggerNames: string[];
  permissions?: unknown;
  env?: unknown;
  defaults?: unknown;
  concurrencyRaw?: unknown;
  concurrency?: { group?: string; cancelInProgress?: boolean | string };
  jobs: Record<string, WorkflowJob>;
  lineMap: Map<string, number>;
}

function stripYamlComments(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function checkAliasSafety(rawText: string): void {
  let anchorCount = 0;
  let aliasCount = 0;
  let blockIndent: number | null = null;
  const anchorOrder = new Map<string, number>();
  let chainedAliases = 0;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (blockIndent !== null) {
      if (indent > blockIndent) continue;
      blockIndent = null;
    }
    const clean = stripYamlComments(rawLine);
    if (/:\s*[|>](?:[+-]\d*|\d+[+-]?)?\s*$/.test(clean)) {
      blockIndent = indent;
    }

    const unquoted = clean.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
    const anchorsInLine = [...unquoted.matchAll(/(?:^|[\s:\[,{])&([A-Za-z0-9_-]+)/g)];
    const aliasesInLine = [...unquoted.matchAll(/(?:^|[\s:\[,{])\*([A-Za-z0-9_-]+)/g)];
    anchorCount += anchorsInLine.length;
    aliasCount += aliasesInLine.length;

    for (const m of anchorsInLine) {
      anchorOrder.set(m[1]!, anchorOrder.size);
      if (aliasesInLine.length > 0) chainedAliases += aliasesInLine.length;
    }
    if (anchorCount > MAX_YAML_ANCHORS) {
      throw new Error(`YAML exceeds anchor limit (${MAX_YAML_ANCHORS})`);
    }
    if (aliasCount > MAX_YAML_ALIASES) {
      throw new Error(`YAML exceeds alias limit (${MAX_YAML_ALIASES})`);
    }
    if (chainedAliases >= 12) {
      throw new Error('YAML alias expansion pattern rejected as potential alias bomb');
    }
  }
}

function checkAstBounds(root: unknown): void {
  let visited = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    visited++;
    if (visited > MAX_YAML_NODES) {
      throw new Error(`YAML exceeds node budget (${MAX_YAML_NODES})`);
    }
    if (current.depth > MAX_YAML_DEPTH) {
      throw new Error(`YAML exceeds nesting depth (${MAX_YAML_DEPTH})`);
    }
    const val = current.value;
    if (Array.isArray(val)) {
      for (const item of val) stack.push({ value: item, depth: current.depth + 1 });
    } else if (val && typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) {
        stack.push({ value: v, depth: current.depth + 1 });
      }
    }
  }
}

/** Lightweight indentation-aware line index for top-level keys, jobs, runs-on, concurrency, and steps. */
export function buildLineMap(rawText: string): Map<string, number> {
  const map = new Map<string, number>();
  const lines = rawText.split(/\r?\n/);
  let blockIndent: number | null = null;
  let inJobs = false;
  let jobsIndent = -1;
  let currentJob: string | null = null;
  let jobIndent = -1;
  let jobPropIndent = -1;
  let inSteps = false;
  let stepsIndent = -1;
  let stepItemIndent = -1;
  let stepIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (blockIndent !== null) {
      if (indent > blockIndent) continue;
      blockIndent = null;
    }
    const lineNo = i + 1;
    const clean = stripYamlComments(raw);
    const startsBlock = /:\s*[|>][+-]?\d*\s*$/.test(clean);

    if (indent === 0) {
      inJobs = false;
      currentJob = null;
      jobPropIndent = -1;
      inSteps = false;
      stepItemIndent = -1;
      const topMatch = clean.match(/^['"]?([A-Za-z0-9_.-]+)['"]?\s*:/);
      if (topMatch) {
        const key = topMatch[1]!;
        if (!map.has(key)) map.set(key, lineNo);
        if (key === 'jobs') {
          inJobs = true;
          jobsIndent = indent;
        }
      }
    } else if (inJobs) {
      if (indent <= jobsIndent) {
        inJobs = false;
        currentJob = null;
        jobPropIndent = -1;
        inSteps = false;
        stepItemIndent = -1;
      } else if (currentJob === null || indent === jobIndent) {
        const jobMatch = clean.trimStart().match(/^['"]?([A-Za-z0-9_.-]+)['"]?\s*:/);
        if (jobMatch) {
          currentJob = jobMatch[1]!;
          jobIndent = indent;
          jobPropIndent = -1;
          inSteps = false;
          stepItemIndent = -1;
          stepIdx = -1;
          map.set(`jobs.${currentJob}`, lineNo);
        }
      } else if (currentJob !== null && indent > jobIndent) {
        const ts = clean.trimStart();
        const isSeqItem = ts.startsWith('- ') || ts === '-';
        if (inSteps && (indent < stepsIndent || (indent === stepsIndent && !isSeqItem))) {
          inSteps = false;
          stepItemIndent = -1;
        }
        if (inSteps) {
          if (isSeqItem) {
            if (stepItemIndent === -1) stepItemIndent = indent;
            if (indent === stepItemIndent) {
              stepIdx++;
              map.set(`jobs.${currentJob}.steps[${stepIdx}]`, lineNo);
            }
          }
        } else {
          const propMatch = ts.match(/^['"]?([A-Za-z0-9_.-]+)['"]?\s*:/);
          if (propMatch) {
            if (jobPropIndent === -1) jobPropIndent = indent;
            if (indent === jobPropIndent) {
              const prop = propMatch[1]!;
              map.set(`jobs.${currentJob}.${prop}`, lineNo);
              if (prop === 'steps') {
                inSteps = true;
                stepsIndent = indent;
                stepItemIndent = -1;
                stepIdx = -1;
              }
            }
          }
        }
      }
    }

    if (startsBlock) blockIndent = indent;
  }
  return map;
}

const PREDICATE_FNS = new Set(['contains', 'startswith', 'endswith', 'hashfiles']);
const CMP_OPS = new Set(['==', '!=', '<=', '>=', '<', '>']);

type ExprToken = { kind: 'str' | 'op' | 'ident' | 'lparen' | 'rparen' | 'comma'; value: string };

function tokenizeActionsExpr(expr: string): ExprToken[] {
  const tokens: ExprToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let val = '';
      i++;
      while (i < expr.length) {
        if (expr[i] === quote) {
          if (quote === "'" && expr[i + 1] === "'") { val += "'"; i += 2; continue; }
          i++;
          break;
        }
        val += expr[i++];
      }
      tokens.push({ kind: 'str', value: val });
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||') {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if (ch === '<' || ch === '>' || ch === '!') {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(') { tokens.push({ kind: 'lparen', value: ch }); i++; continue; }
    if (ch === ')') { tokens.push({ kind: 'rparen', value: ch }); i++; continue; }
    if (ch === ',') { tokens.push({ kind: 'comma', value: ch }); i++; continue; }
    const ident = expr.slice(i).match(/^[A-Za-z0-9_.*-]+/);
    if (ident) {
      tokens.push({ kind: 'ident', value: ident[0]! });
      i += ident[0]!.length;
      continue;
    }
    i++;
  }
  return tokens;
}

function extractQuotedRunnerLiterals(exprText: string): string[] {
  const found = new Set<string>();
  for (const m of exprText.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
    const tokens = tokenizeActionsExpr(m[1] ?? '');
    const callStack: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.kind === 'lparen') {
        const prev = i > 0 ? tokens[i - 1] : undefined;
        callStack.push(prev?.kind === 'ident' ? prev.value.toLowerCase() : '');
        continue;
      }
      if (tok.kind === 'rparen') {
        callStack.pop();
        continue;
      }
      if (tok.kind !== 'str') continue;
      if (callStack.some((fn) => PREDICATE_FNS.has(fn))) continue;
      const prev = i > 0 ? tokens[i - 1] : undefined;
      const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
      if ((prev?.kind === 'op' && CMP_OPS.has(prev.value)) || (next?.kind === 'op' && CMP_OPS.has(next.value))) {
        continue;
      }
      const candidate = tok.value.trim();
      if (!/^[A-Za-z0-9._-]{3,80}$/.test(candidate)) continue;
      const cls = classifyRunnerLabel(candidate);
      if (cls.isKnown || cls.isPremium || cls.vcpus !== null) {
        found.add(candidate);
      }
    }
  }
  return [...found];
}

function expandReachableMatrixCombos(matrixObj: Record<string, unknown>, targetKey: string): Record<string, unknown>[] | null {
  const axes: Array<[string, unknown[]]> = [];
  let total = 1;
  for (const [k, v] of Object.entries(matrixObj)) {
    if (k === 'include' || k === 'exclude') continue;
    if (!Array.isArray(v)) continue;
    axes.push([k, v]);
    total *= Math.max(v.length, 1);
  }
  if (axes.length === 0 || !axes.some(([k]) => k === targetKey) || total > 256) return null;

  let combos: Record<string, unknown>[] = [{}];
  for (const [axisKey, values] of axes) {
    const next: Record<string, unknown>[] = [];
    for (const combo of combos) {
      for (const val of values) {
        next.push({ ...combo, [axisKey]: val });
      }
    }
    combos = next;
  }

  const excludes = Array.isArray(matrixObj.exclude)
    ? matrixObj.exclude.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && !Array.isArray(e)))
    : [];
  if (excludes.length > 0) {
    combos = combos.filter((combo) =>
      !excludes.some((ex) => {
        const entries = Object.entries(ex);
        return entries.length > 0 && entries.every(([k, v]) => combo[k] === v);
      }),
    );
  }
  return combos;
}

function collectMatrixStringValue(val: unknown, out: Set<string>): boolean {
  if (typeof val !== 'string') return false;
  if (val.includes('${{')) {
    for (const lit of extractQuotedRunnerLiterals(val)) out.add(lit);
    return true;
  }
  out.add(val.trim());
  return false;
}

function extractMatrixValues(
  matrixObj: Record<string, unknown> | undefined,
  key: string,
): { labels: string[]; unresolved: boolean } | null {
  if (!matrixObj || typeof matrixObj !== 'object') return null;
  const out = new Set<string>();
  let unresolved = false;

  const combos = expandReachableMatrixCombos(matrixObj, key);
  if (combos !== null) {
    for (const combo of combos) {
      if (collectMatrixStringValue(combo[key], out)) unresolved = true;
    }
  } else {
    const direct = matrixObj[key];
    const singleAxisExcluded = new Set<unknown>();
    if (Array.isArray(matrixObj.exclude)) {
      for (const ex of matrixObj.exclude) {
        if (ex && typeof ex === 'object' && !Array.isArray(ex)) {
          const entries = Object.entries(ex as Record<string, unknown>);
          if (entries.length === 1 && entries[0]![0] === key) singleAxisExcluded.add(entries[0]![1]);
        }
      }
    }
    if (Array.isArray(direct)) {
      for (const v of direct) {
        if (singleAxisExcluded.has(v)) continue;
        if (collectMatrixStringValue(v, out)) unresolved = true;
      }
    } else if (collectMatrixStringValue(direct, out)) {
      unresolved = true;
    }
  }

  const inc = matrixObj.include;
  if (Array.isArray(inc)) {
    for (const entry of inc) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        if (collectMatrixStringValue((entry as Record<string, unknown>)[key], out)) unresolved = true;
      }
    }
  }
  return out.size > 0 || unresolved ? { labels: [...out], unresolved } : null;
}

/** Classify a job's runs-on field into literal, matrix, runtime_dynamic, or unknown. */
export function classifyRunsOn(
  rawRunsOn: unknown,
  matrixObj?: Record<string, unknown>,
): RunsOnClassification {
  if (rawRunsOn === undefined || rawRunsOn === null) {
    return { kind: 'unknown', raw: '', labels: [], unresolved: false };
  }

  if (typeof rawRunsOn === 'string') {
    const trimmed = rawRunsOn.trim();
    if (!trimmed.includes('${{')) {
      return { kind: 'literal', raw: trimmed, labels: [trimmed], unresolved: false };
    }
    const matrixExpr = trimmed.match(/^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$/);
    if (matrixExpr) {
      const mat = extractMatrixValues(matrixObj, matrixExpr[1]!);
      if (mat) {
        return {
          kind: mat.unresolved ? 'runtime_dynamic' : 'matrix',
          raw: trimmed,
          labels: mat.labels,
          unresolved: mat.unresolved,
        };
      }
    }
    return {
      kind: 'runtime_dynamic',
      raw: trimmed,
      labels: extractQuotedRunnerLiterals(trimmed),
      unresolved: true,
    };
  }

  if (Array.isArray(rawRunsOn)) {
    const raw = JSON.stringify(rawRunsOn);
    const labels: string[] = [];
    let hasMatrix = false;
    let unresolved = false;
    for (const entry of rawRunsOn) {
      if (typeof entry !== 'string') continue;
      const sub = classifyRunsOn(entry, matrixObj);
      if (sub.unresolved) unresolved = true;
      if (sub.kind === 'matrix') hasMatrix = true;
      labels.push(...sub.labels);
    }
    return {
      kind: unresolved ? 'runtime_dynamic' : hasMatrix ? 'matrix' : labels.length > 0 ? 'literal' : 'unknown',
      raw,
      labels: [...new Set(labels)],
      unresolved,
    };
  }

  if (typeof rawRunsOn === 'object') {
    const obj = rawRunsOn as Record<string, unknown>;
    const raw = JSON.stringify(obj);
    const labels: string[] = [];
    let unresolved = false;
    if (typeof obj.group === 'string') {
      if (obj.group.includes('${{')) {
        unresolved = true;
        labels.push(...extractQuotedRunnerLiterals(obj.group));
      } else {
        labels.push(obj.group.trim());
      }
    }
    if (obj.labels !== undefined) {
      const sub = classifyRunsOn(obj.labels, matrixObj);
      if (sub.unresolved) unresolved = true;
      labels.push(...sub.labels);
    }
    return {
      kind: unresolved ? 'runtime_dynamic' : labels.length > 0 ? 'literal' : 'unknown',
      raw,
      labels: [...new Set(labels)],
      unresolved,
    };
  }

  return { kind: 'unknown', raw: String(rawRunsOn), labels: [], unresolved: false };
}

function slugifyToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** Deterministic step identifier that never depends on source line numbers. */
export function stableStepId(step: { id?: string; name?: string; uses?: string; run?: string }): string {
  if (step.id && step.id.trim()) return `id-${slugifyToken(step.id)}`;
  if (step.name && step.name.trim()) return `name-${slugifyToken(step.name)}`;
  if (step.uses && step.uses.trim()) {
    const withoutRef = step.uses.trim().split('@')[0]!;
    return `uses-${slugifyToken(withoutRef)}`;
  }
  const normalizedRun = (step.run ?? '').replace(/\s+/g, ' ').trim();
  const hash = crypto.createHash('sha256').update(normalizedRun).digest('hex').slice(0, 12);
  return `run-${hash}`;
}

function parseConcurrency(raw: unknown): { group?: string; cancelInProgress?: boolean | string } | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    return { group: raw.trim(), cancelInProgress: false };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const group = typeof obj.group === 'string' ? obj.group : undefined;
    const cip = obj['cancel-in-progress'];
    const cancelInProgress = typeof cip === 'boolean' || typeof cip === 'string' ? cip : undefined;
    return { group, cancelInProgress };
  }
  return undefined;
}

export const EXPLICIT_SHARD_AXIS_RE = /^(?:shard|shards|shard[_-]?(?:id|index|num|number)|slice|chunk|partition|bucket|split)$/i;
const EXPLICIT_SHARD_JOB_NAME_MATRIX_RE = /\$\{\{[^}]*\bmatrix\.(?:shard|shards|shard[_-]?(?:id|index|num|number)|slice|chunk|partition|bucket|split)\b[^}]*\}\}/i;

function parseNeeds(raw: unknown): string[] {
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()];
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map((v) => v.trim());
  }
  return [];
}

function parseMatrixInfo(rawMatrix: unknown, jobName?: string): WorkflowJobMatrix | undefined {
  if (rawMatrix === undefined || rawMatrix === null) return undefined;
  const nameHasShardRef = Boolean(jobName && EXPLICIT_SHARD_JOB_NAME_MATRIX_RE.test(jobName));
  if (typeof rawMatrix === 'string') {
    const rawExpr = rawMatrix.trim();
    return {
      keys: [],
      isDynamicExpr: rawExpr.includes('${{'),
      rawExpr,
      hasExplicitShardAxis: nameHasShardRef,
      maxCombos: null,
    };
  }
  if (typeof rawMatrix !== 'object' || Array.isArray(rawMatrix)) return undefined;
  const obj = rawMatrix as Record<string, unknown>;
  const keySet = new Set<string>();
  let isDynamicExpr = false;
  let combos: number | null = 1;
  let hasAxes = false;

  for (const [k, v] of Object.entries(obj)) {
    if (k === 'include' || k === 'exclude') continue;
    keySet.add(k);
    hasAxes = true;
    if (Array.isArray(v)) {
      if (combos !== null) combos *= Math.max(v.length, 1);
      if (v.some((item) => typeof item === 'string' && item.includes('${{'))) isDynamicExpr = true;
    } else if (typeof v === 'string' && v.includes('${{')) {
      isDynamicExpr = true;
      combos = null;
    } else {
      combos = null;
    }
  }
  let includeCount = 0;
  if (Array.isArray(obj.include)) {
    for (const item of obj.include) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        includeCount++;
        for (const [ik, iv] of Object.entries(item as Record<string, unknown>)) {
          keySet.add(ik);
          if (typeof iv === 'string' && iv.includes('${{')) isDynamicExpr = true;
        }
      }
    }
  }
  const keys = [...keySet];
  const maxCombos = isDynamicExpr ? null : hasAxes ? (combos ?? 0) + includeCount : includeCount || null;
  const hasExplicitShardAxis = nameHasShardRef || keys.some((k) => EXPLICIT_SHARD_AXIS_RE.test(k));
  return { keys, isDynamicExpr, hasExplicitShardAxis, maxCombos };
}

function parseTriggers(rawOn: unknown): Record<string, unknown> {
  if (typeof rawOn === 'string') return { [rawOn]: {} };
  if (Array.isArray(rawOn)) {
    const out: Record<string, unknown> = {};
    for (const item of rawOn) {
      if (typeof item === 'string') out[item] = {};
    }
    return out;
  }
  if (rawOn && typeof rawOn === 'object') {
    return rawOn as Record<string, unknown>;
  }
  return {};
}

function parseSteps(jobId: string, rawSteps: unknown, lineMap: Map<string, number>): WorkflowStep[] {
  if (!Array.isArray(rawSteps)) return [];
  const steps: WorkflowStep[] = [];
  const seenStable = new Map<string, number>();
  for (let idx = 0; idx < rawSteps.length; idx++) {
    const entry = rawSteps[idx];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const s = entry as Record<string, unknown>;
    const id = typeof s.id === 'string' ? s.id : undefined;
    const name = typeof s.name === 'string' ? s.name : undefined;
    const uses = typeof s.uses === 'string' ? s.uses : undefined;
    const run = typeof s.run === 'string' ? s.run : undefined;
    const baseStableId = stableStepId({ id, name, uses, run });
    const count = (seenStable.get(baseStableId) ?? 0) + 1;
    seenStable.set(baseStableId, count);
    const stableId = count === 1 ? baseStableId : `${baseStableId}#${count}`;
    steps.push({
      index: idx,
      id,
      name,
      uses,
      run,
      with: s.with && typeof s.with === 'object' && !Array.isArray(s.with)
        ? (s.with as Record<string, unknown>)
        : undefined,
      env: s.env && typeof s.env === 'object' && !Array.isArray(s.env)
        ? (s.env as Record<string, unknown>)
        : undefined,
      if: typeof s.if === 'string' ? s.if : undefined,
      timeoutMinutes: typeof s['timeout-minutes'] === 'number' || typeof s['timeout-minutes'] === 'string'
        ? s['timeout-minutes']
        : undefined,
      stableId,
      line: lineMap.get(`jobs.${jobId}.steps[${idx}]`),
    });
  }
  return steps;
}

/** Parse a GitHub Actions workflow YAML file with strict byte, alias, node, and depth bounds. */
export function parseWorkflowYaml(file: string, rawText: string): ParsedWorkflow {
  if (Buffer.byteLength(rawText, 'utf8') > MAX_WORKFLOW_BYTES) {
    throw new Error(`Workflow exceeds ${MAX_WORKFLOW_BYTES} byte limit`);
  }
  checkAliasSafety(rawText);
  const parsed = Bun.YAML.parse(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Workflow root must be a YAML mapping');
  }
  checkAstBounds(parsed);
  const doc = parsed as Record<string, unknown>;
  const lineMap = buildLineMap(rawText);
  const triggers = parseTriggers(doc.on ?? doc['true']);
  const jobs: Record<string, WorkflowJob> = {};

  if (doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs)) {
    for (const [jobId, rawJob] of Object.entries(doc.jobs as Record<string, unknown>)) {
      if (!rawJob || typeof rawJob !== 'object' || Array.isArray(rawJob)) continue;
      const j = rawJob as Record<string, unknown>;
      const jobName = typeof j.name === 'string' ? j.name : undefined;
      const strategy = j.strategy && typeof j.strategy === 'object' ? (j.strategy as Record<string, unknown>) : undefined;
      const rawMatrix = strategy?.matrix;
      const matrix = rawMatrix && typeof rawMatrix === 'object' && !Array.isArray(rawMatrix)
        ? (rawMatrix as Record<string, unknown>)
        : undefined;
      const maxParallelRaw = strategy?.['max-parallel'];
      const maxParallel = typeof maxParallelRaw === 'number' && Number.isFinite(maxParallelRaw) && maxParallelRaw > 0
        ? Math.floor(maxParallelRaw)
        : undefined;
      const envVal = typeof j.environment === 'string'
        ? j.environment
        : j.environment && typeof j.environment === 'object' && typeof (j.environment as Record<string, unknown>).name === 'string'
          ? String((j.environment as Record<string, unknown>).name)
          : undefined;

      jobs[jobId] = {
        id: jobId,
        name: jobName,
        uses: typeof j.uses === 'string' ? j.uses : undefined,
        if: typeof j.if === 'string' ? j.if : undefined,
        needs: parseNeeds(j.needs),
        needsLine: lineMap.get(`jobs.${jobId}.needs`),
        env: j.env && typeof j.env === 'object' && !Array.isArray(j.env)
          ? (j.env as Record<string, unknown>)
          : undefined,
        strategyRaw: j.strategy,
        maxParallel,
        matrix: parseMatrixInfo(rawMatrix, jobName),
        continueOnError: typeof j['continue-on-error'] === 'boolean' || typeof j['continue-on-error'] === 'string'
          ? j['continue-on-error']
          : undefined,
        runsOnRaw: j['runs-on'],
        raw: j,
        runsOn: classifyRunsOn(j['runs-on'], matrix),
        timeoutMinutes: typeof j['timeout-minutes'] === 'number' || typeof j['timeout-minutes'] === 'string'
          ? j['timeout-minutes']
          : undefined,
        concurrency: parseConcurrency(j.concurrency),
        environment: envVal,
        steps: parseSteps(jobId, j.steps, lineMap),
        line: lineMap.get(`jobs.${jobId}`),
        runsOnLine: lineMap.get(`jobs.${jobId}.runs-on`),
      };
    }
  }

  return {
    file,
    name: typeof doc.name === 'string' ? doc.name : undefined,
    rawText,
    triggers,
    triggerNames: Object.keys(triggers),
    permissions: doc.permissions,
    env: doc.env,
    defaults: doc.defaults,
    concurrencyRaw: doc.concurrency,
    concurrency: parseConcurrency(doc.concurrency),
    jobs,
    lineMap,
  };
}
