/**
 * first-use-visual-gate-cli — Strict CLI parser for `gstack-first-use visual-gate`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FirstUseError } from './first-use';

function splitFirst(value: string, sep: string, count: number): string[] {
  const parts: string[] = [];
  let rest = value;
  for (let i = 0; i < count; i++) {
    const idx = rest.indexOf(sep);
    if (idx < 0) break;
    parts.push(rest.slice(0, idx));
    rest = rest.slice(idx + sep.length);
  }
  parts.push(rest);
  return parts;
}

const VALUE_FLAGS = new Set([
  '--run',
  '--spec',
  '--build-fingerprint',
  '--screenshot',
  '--form-factor',
  '--benchmark',
  '--benchmark-source',
  '--benchmark-app',
  '--benchmark-ref',
  '--benchmark-notes',
  '--judge',
  '--defect',
]);
const INLINE_FLAGS = [
  '--build-fingerprint',
  '--screenshot',
  '--form-factor',
  '--benchmark',
  '--benchmark-source',
  '--benchmark-app',
  '--benchmark-ref',
  '--benchmark-notes',
  '--judge',
  '--defect',
];

function collectValidatedFlags(argv: string[]): { map: Map<string, string[]> } | { usage: string } {
  const map = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === '--json') continue;
    if (!VALUE_FLAGS.has(tok)) return { usage: `unknown visual-gate argument: ${tok}` };
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      return { usage: `${tok} requires a value` };
    }
    const list = map.get(tok) ?? [];
    list.push(next);
    map.set(tok, list);
    i++;
  }
  return { map };
}

export interface ParsedVisualGateCli {
  input: unknown;
  baseDir: string;
}

/** Parses either --spec <json> or inline repeatable visual-gate CLI flags with strict arity validation. */
export function parseVisualGateCli(argv: string[]): ParsedVisualGateCli | { usage: string } | { error: FirstUseError } {
  const collected = collectValidatedFlags(argv);
  if ('usage' in collected) return collected;
  const { map } = collected;
  const specList = map.get('--spec');
  if (specList && specList.length > 1) return { usage: 'pass --spec at most once' };
  const specPath = specList?.[0];
  const hasInline = INLINE_FLAGS.some(f => map.has(f));
  if (specPath && hasInline) {
    return { usage: 'visual-gate accepts either --spec <file.json> or inline flags, not both' };
  }
  if (specPath) {
    let parsed: unknown;
    try { parsed = JSON.parse(fs.readFileSync(specPath, 'utf8')); } catch {
      return { error: { code: 'FIRST_USE_RECORD_INVALID', detail: `${specPath} is not a readable JSON visual-gate spec` } };
    }
    return { input: parsed, baseDir: path.dirname(path.resolve(specPath)) };
  }
  if (!hasInline) {
    return { usage: 'visual-gate needs --spec <visual-gate.json> or --build-fingerprint, --screenshot, --form-factor, --benchmark, and --judge flags' };
  }
  const build_fingerprint = map.get('--build-fingerprint')?.[0] ?? '';
  const sharedFormFactor = map.get('--form-factor')?.[0] ?? '';
  const screenshots = (map.get('--screenshot') ?? []).map(raw => {
    if (!raw.includes('|')) return { path: raw, form_factor: sharedFormFactor };
    const [imgPath, formFactor, screen] = splitFirst(raw, '|', 2);
    return { path: imgPath ?? '', form_factor: formFactor ?? '', ...(screen ? { screen } : {}) };
  });
  const benchmarks: Array<Record<string, string>> = (map.get('--benchmark') ?? []).map(raw => {
    const [source, app, reference, notes] = splitFirst(raw, '|', 3);
    return { source: source ?? '', app: app ?? '', reference: reference ?? '', notes: notes ?? '' };
  });
  const bSource = map.get('--benchmark-source')?.[0];
  const bApp = map.get('--benchmark-app')?.[0];
  const bRef = map.get('--benchmark-ref')?.[0];
  const bNotes = map.get('--benchmark-notes')?.[0];
  if (bSource || bApp || bRef || bNotes) {
    benchmarks.push({ source: bSource ?? '', app: bApp ?? '', reference: bRef ?? '', notes: bNotes ?? '' });
  }
  const judges = (map.get('--judge') ?? []).map(raw => {
    const [model, verdict, summary, digestsRaw] = splitFirst(raw, '|', 3);
    const screenshot_sha256s = (digestsRaw ?? '').split(',').map(s => s.trim()).filter(Boolean);
    return { model: model ?? '', verdict: verdict ?? '', summary: summary ?? '', screenshot_sha256s };
  });
  const findings = (map.get('--defect') ?? []).map(raw => {
    const [id, severity, category, status, summary, resolution] = splitFirst(raw, '|', 5);
    return {
      id: id ?? '',
      severity: severity ?? '',
      category: category ?? '',
      status: status ?? '',
      summary: summary ?? '',
      ...(resolution ? { resolution } : {}),
    };
  });
  return { input: { build_fingerprint, screenshots, benchmarks, judges, findings }, baseDir: process.cwd() };
}
