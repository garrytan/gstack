#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * gstack-design-md — inspect, lint, export, diff, convert, and read DESIGN.md in the open format.
 *
 *   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts check [DESIGN.md]
 *   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts lint [DESIGN.md] [--json]
 *   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts export [DESIGN.md] --format css-tailwind|json-tailwind|dtcg [--out <path>]
 *   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts diff <prev> <next> [--json] [--fail-on-drop]
 *   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts convert [DESIGN.md] [--write]
 *   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts tokens [DESIGN.md]
 *   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null run ~/.claude/skills/gstack/bin/gstack-design-md.ts mark <spec|legacy-keep> [DESIGN.md]
 *
 * check    DESIGN_MD_FORMAT: spec | legacy | unknown | missing (+ DESIGN_MD_REASON for unknown),
 *          DESIGN_MD_MARKER: spec | legacy-keep | none. Exit 0.
 * lint     Strict open-format schema validation (rejects scalar typography, non-flat/dotted keys,
 *          duplicate YAML keys, placeholders/empty values, broken CSS values, and broken {path} refs).
 *          Exit 0 valid, 1 invalid.
 * export   Deterministic exporter to Tailwind v4 CSS @theme (css-tailwind), Tailwind v3
 *          theme.extend JSON (json-tailwind), or W3C DTCG 2025.10 JSON (dtcg). Warns on stderr for
 *          unmapped top-level categories and refuses to overwrite its source file.
 * diff     Compares two DESIGN.md files across tokens (raw + resolved), sections, and Decisions Log
 *          entries, highlighting removed/dropped items. Exit 0 (or 1 with --fail-on-drop if dropped).
 * convert  Legacy → spec (lib/design-md.ts convertLegacy). Prints the result; with --write,
 *          backs the original up to DESIGN.md.legacy.bak and writes temp+rename. Refuses an
 *          ambiguous file (DESIGN_MD_CONVERT_REFUSED, exit 2) and a non-legacy one (exit 1).
 * tokens   Flat token map as JSON ({"colors.primary": "#F59E0B", ...}); {path} refs resolved;
 *          invalid refs listed under "errors" (DESIGN_MD_TOKEN_REF_INVALID). Exit 0.
 * mark     Persist the user's one-time format choice inside the file: a file that opens with
 *          front matter gets a YAML comment on line 2, any other file an HTML comment on
 *          line 1. A text-level splice: every other byte is untouched. Refuses a choice that
 *          contradicts the file (spec on a non-spec file, legacy-keep on a spec file), exit 2.
 *
 * Exit 3 + DESIGN_MD_INTERNAL_ERROR is a gstack bug. YAML errors never propagate: a file whose
 * front matter does not parse is `unknown` with a reason.
 */
import * as fs from 'fs';
import * as path from 'path';
import { SENTINEL } from '../lib/design-detect-contract';
import { atomicWriteSync } from '../lib/fs-atomic';
import {
  parseDesignMd, detectFormat, convertLegacy, renderDesignMd, tokensFlat, insertMarker,
  lintDesignMd, exportDesignMd, diffDesignMd,
  type DesignMdDoc, type FormatChoice, type ExportFormat, type DesignMdDiffResult,
  FORMAT_CHOICES, EXPORT_FORMATS, DesignMdEditRefused,
} from '../lib/design-md';

/** The file itself, through any symlink (a `DESIGN.md -> docs/DESIGN.md` layout must edit the target, never replace the link). */
function resolveFile(arg?: string): string {
  const p = path.resolve(arg ?? 'DESIGN.md');
  try { return fs.realpathSync(p); } catch { return p; }
}

type LoadOutcome =
  | { kind: 'ok'; text: string; doc: DesignMdDoc }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

function loadOutcome(file: string): LoadOutcome {
  try {
    const text = fs.readFileSync(file, 'utf-8');
    return { kind: 'ok', text, doc: parseDesignMd(text) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'error', message: e?.message ?? String(err) };
  }
}

function load(file: string): { text: string; doc: DesignMdDoc } | null {
  const res = loadOutcome(file);
  return res.kind === 'ok' ? { text: res.text, doc: res.doc } : null;
}

function isSameFile(a: string, b: string): boolean {
  if (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b) return true;
  try {
    const sa = fs.statSync(a, { bigint: true });
    const sb = fs.statSync(b, { bigint: true });
    return sa.dev === sb.dev && sa.ino === sb.ino && sa.ino !== 0n;
  } catch {
    return false;
  }
}

interface ParsedCliArgs {
  bools: Set<string>;
  values: Map<string, string>;
  positional: string[];
  error?: string;
}

function parseSubcommandArgs(
  args: string[],
  allowedBools: ReadonlySet<string>,
  allowedValues: ReadonlySet<string>,
): ParsedCliArgs {
  const bools = new Set<string>();
  const values = new Map<string, string>();
  const positional: string[] = [];
  let endOfOpts = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (endOfOpts || !a.startsWith('--')) { positional.push(a); continue; }
    if (a === '--') { endOfOpts = true; continue; }
    const eq = a.indexOf('=');
    const flag = eq >= 0 ? a.slice(0, eq) : a;
    if (allowedBools.has(flag)) {
      if (eq >= 0) return { bools, values, positional, error: `flag ${flag} does not take a value` };
      bools.add(flag);
      continue;
    }
    if (allowedValues.has(flag)) {
      const val = eq >= 0 ? a.slice(eq + 1) : args[++i];
      if (val === undefined || val === '' || (eq < 0 && val.startsWith('--'))) {
        return { bools, values, positional, error: `flag ${flag} requires a value` };
      }
      values.set(flag, val);
      continue;
    }
    return { bools, values, positional, error: `unknown flag: ${flag}` };
  }
  return { bools, values, positional };
}

function runLint(args: string[]): number {
  const parsed = parseSubcommandArgs(args, new Set(['--json']), new Set());
  if (parsed.error || parsed.positional.length > 1) {
    process.stderr.write(`${parsed.error ? parsed.error + '\n' : ''}usage: gstack-design-md.ts lint [DESIGN.md] [--json]\n`);
    return 2;
  }
  const file = resolveFile(parsed.positional[0]);
  const outcome = loadOutcome(file);
  if (outcome.kind === 'error') {
    const diag = { severity: 'error' as const, code: 'file-unreadable', path: '', message: `cannot read ${file}: ${outcome.message}` };
    if (parsed.bools.has('--json')) {
      process.stdout.write(JSON.stringify({ file, valid: false, format: 'unknown', tokenCount: 0, errorCount: 1, warningCount: 0, errors: [diag], warnings: [] }, null, 2) + '\n');
    } else {
      process.stdout.write(`ERROR [file-unreadable] (file): ${diag.message}\nFAIL: ${file} (1 error, 0 warnings)\n`);
    }
    return 1;
  }

  const loaded = outcome.kind === 'ok' ? outcome : null;
  const result = lintDesignMd(loaded?.doc ?? null);
  const tokenCount = Object.keys(tokensFlat(loaded?.doc.frontmatter ?? null).tokens).length;

  if (parsed.bools.has('--json')) {
    process.stdout.write(JSON.stringify({
      file,
      valid: result.valid,
      format: result.format,
      tokenCount,
      errorCount: result.errors.length,
      warningCount: result.warnings.length,
      errors: result.errors,
      warnings: result.warnings,
    }, null, 2) + '\n');
    return result.valid ? 0 : 1;
  }

  for (const d of result.errors) {
    const loc = d.path || '(file)';
    process.stdout.write(`ERROR [${d.code}] ${loc}: ${d.message}${d.hint ? ` (hint: ${d.hint})` : ''}\n`);
  }
  for (const d of result.warnings) {
    const loc = d.path || '(file)';
    process.stdout.write(`WARN [${d.code}] ${loc}: ${d.message}${d.hint ? ` (hint: ${d.hint})` : ''}\n`);
  }
  if (result.valid) {
    process.stdout.write(`OK: ${file} (${result.format}, ${tokenCount} token${tokenCount === 1 ? '' : 's'}, ${result.warnings.length} warning${result.warnings.length === 1 ? '' : 's'})\n`);
    return 0;
  }
  process.stdout.write(`FAIL: ${file} (${result.errors.length} error${result.errors.length === 1 ? '' : 's'}, ${result.warnings.length} warning${result.warnings.length === 1 ? '' : 's'})\n`);
  return 1;
}

function runExport(args: string[]): number {
  const parsed = parseSubcommandArgs(args, new Set(), new Set(['--format', '--out']));
  const format = parsed.values.get('--format') as ExportFormat | undefined;
  if (parsed.error || parsed.positional.length > 1 || !format || !(EXPORT_FORMATS as readonly string[]).includes(format)) {
    const reason = parsed.error ?? (!format ? 'missing required --format flag' : `unsupported format "${format}"`);
    process.stderr.write(`${reason}\nusage: gstack-design-md.ts export [DESIGN.md] --format ${EXPORT_FORMATS.join('|')} [--out <path>]\n`);
    return 2;
  }
  const file = resolveFile(parsed.positional[0]);
  const outArg = parsed.values.get('--out');
  const outPath = outArg ? resolveFile(outArg) : null;
  if (outPath && isSameFile(file, outPath)) {
    process.stderr.write(`ERROR: --out resolves to the input file (${file}); refusing to overwrite source DESIGN.md\n`);
    return 2;
  }
  let existingMode: number | undefined;
  if (outPath) {
    try {
      const st = fs.statSync(outPath);
      if (st.isDirectory()) {
        process.stderr.write(`ERROR: --out path is a directory (${outPath}); pass a file path\n`);
        return 2;
      }
      existingMode = st.mode & 0o7777;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e?.code !== 'ENOENT') {
        process.stderr.write(`ERROR: cannot access --out path (${outPath}): ${e?.message ?? String(err)}\n`);
        return 1;
      }
    }
  }

  const outcome = loadOutcome(file);
  if (outcome.kind === 'error') {
    process.stderr.write(`ERROR [file-unreadable] (file): cannot read ${file}: ${outcome.message}\n`);
    return 1;
  }
  const result = exportDesignMd(outcome.kind === 'ok' ? outcome.doc : null, format);
  if (!result.ok) {
    for (const d of result.errors) {
      process.stderr.write(`ERROR [${d.code}] ${d.path || '(file)'}: ${d.message}\n`);
    }
    return 1;
  }
  for (const w of result.warnings) process.stderr.write(`WARN: ${w}\n`);

  if (outPath) {
    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      atomicWriteSync(outPath, result.output, existingMode !== undefined ? { mode: existingMode } : {});
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      process.stderr.write(`ERROR: cannot write ${outPath}: ${e?.message ?? String(err)}\n`);
      return 1;
    }
    process.stdout.write(`WROTE: ${outPath} (${format}, ${result.exportedCount} token${result.exportedCount === 1 ? '' : 's'})\n`);
  } else {
    process.stdout.write(result.output);
  }
  return 0;
}

function formatDiffText(diff: DesignMdDiffResult): string {
  if (!diff.hasChanges) return 'NO CHANGES\n';
  const lines: string[] = [];
  const { tokens, sections, decisions } = diff;

  if (tokens.added.length || tokens.changed.length || tokens.removed.length) {
    lines.push(`TOKENS: +${tokens.added.length} added, ~${tokens.changed.length} changed, -${tokens.removed.length} removed${tokens.removed.length ? ' (DROPPED)' : ''}`);
    for (const t of tokens.added) lines.push(`  + ${t.key}: ${t.value}`);
    for (const t of tokens.changed) {
      if (t.previousRaw !== undefined && t.raw !== undefined && t.previousValue === t.value) {
        lines.push(`  ~ ${t.key}: ${t.previousRaw} -> ${t.raw} (resolved ${t.value})`);
      } else {
        lines.push(`  ~ ${t.key}: ${t.previousValue} -> ${t.value}`);
      }
    }
    for (const t of tokens.removed) lines.push(`  - ${t.key}: ${t.previousValue}  [DROPPED]`);
  }
  if (sections.added.length || sections.changed.length || sections.removed.length) {
    lines.push(`SECTIONS: +${sections.added.length} added, ~${sections.changed.length} changed, -${sections.removed.length} removed${sections.removed.length ? ' (DROPPED)' : ''}`);
    for (const s of sections.added) lines.push(`  + ${s}`);
    for (const s of sections.changed) lines.push(`  ~ ${s}`);
    for (const s of sections.removed) lines.push(`  - ${s}  [DROPPED]`);
  }
  if (decisions.added.length || decisions.changed.length || decisions.removed.length) {
    lines.push(`DECISIONS: +${decisions.added.length} added, ~${decisions.changed.length} changed, -${decisions.removed.length} removed${decisions.removed.length ? ' (DROPPED)' : ''}`);
    for (const d of decisions.added) lines.push(`  + ${d.date ? `[${d.date}] ` : ''}${d.decision}`);
    for (const d of decisions.changed) lines.push(`  ~ ${d.decision}`);
    for (const d of decisions.removed) lines.push(`  - ${d.date ? `[${d.date}] ` : ''}${d.decision}  [DROPPED]`);
  }
  if (diff.hasDrops) {
    const parts: string[] = [];
    if (tokens.removed.length) parts.push(`${tokens.removed.length} token${tokens.removed.length === 1 ? '' : 's'}`);
    if (sections.removed.length) parts.push(`${sections.removed.length} section${sections.removed.length === 1 ? '' : 's'}`);
    if (decisions.removed.length) parts.push(`${decisions.removed.length} decision${decisions.removed.length === 1 ? '' : 's'}`);
    const total = tokens.removed.length + sections.removed.length + decisions.removed.length;
    lines.push(`WARNING: ${total} dropped item${total === 1 ? '' : 's'} detected (${parts.join(', ')})`);
  }
  return lines.join('\n') + '\n';
}

function runDiff(args: string[]): number {
  const parsed = parseSubcommandArgs(args, new Set(['--json', '--fail-on-drop']), new Set());
  if (parsed.error || parsed.positional.length !== 2) {
    process.stderr.write(`${parsed.error ? parsed.error + '\n' : ''}usage: gstack-design-md.ts diff <prev> <next> [--json] [--fail-on-drop]\n`);
    return 2;
  }
  const prevFile = resolveFile(parsed.positional[0]);
  const nextFile = resolveFile(parsed.positional[1]);
  const prevOut = loadOutcome(prevFile);
  if (prevOut.kind !== 'ok') {
    process.stderr.write(`ERROR: ${prevOut.kind === 'missing' ? `file not found: ${prevFile}` : `cannot read ${prevFile}: ${prevOut.message}`}\n`);
    return 1;
  }
  const nextOut = loadOutcome(nextFile);
  if (nextOut.kind !== 'ok') {
    process.stderr.write(`ERROR: ${nextOut.kind === 'missing' ? `file not found: ${nextFile}` : `cannot read ${nextFile}: ${nextOut.message}`}\n`);
    return 1;
  }

  const diff = diffDesignMd(prevOut.doc, nextOut.doc);
  if (diff.errors.length > 0) {
    for (const e of diff.errors) process.stderr.write(`ERROR: cannot diff: ${e}\n`);
    return 1;
  }
  if (parsed.bools.has('--json')) {
    process.stdout.write(JSON.stringify({ prev: prevFile, next: nextFile, ...diff }, null, 2) + '\n');
  } else {
    process.stdout.write(formatDiffText(diff));
  }
  return parsed.bools.has('--fail-on-drop') && diff.hasDrops ? 1 : 0;
}

export function main(argv = process.argv.slice(2)): number {
  const verb = argv[0] ?? '';
  const rest = argv.slice(1);
  const flags = new Set(rest.filter(a => a.startsWith('--')));
  const positional = rest.filter(a => !a.startsWith('--'));

  switch (verb) {
    case 'check': {
      const file = resolveFile(positional[0]);
      const loaded = load(file);
      const { format, reason } = detectFormat(loaded?.doc ?? null);
      process.stdout.write(`${SENTINEL.DESIGN_MD_FORMAT}: ${format}\n`);
      if (reason) process.stdout.write(`${SENTINEL.DESIGN_MD_REASON}: ${reason}\n`);
      process.stdout.write(`${SENTINEL.DESIGN_MD_MARKER}: ${loaded?.doc.marker ?? 'none'}\n`);
      return 0;
    }
    case 'lint':
      return runLint(rest);
    case 'export':
      return runExport(rest);
    case 'diff':
      return runDiff(rest);
    case 'convert': {
      const file = resolveFile(positional[0]);
      const loaded = load(file);
      const { format, code, reason } = detectFormat(loaded?.doc ?? null);
      if (code === 'ambiguous') {
        process.stderr.write(`${SENTINEL.DESIGN_MD_CONVERT_REFUSED}: ${reason}\n`);
        return 2;
      }
      if (format !== 'legacy' || !loaded) {
        process.stderr.write(`${SENTINEL.DESIGN_MD_FORMAT}: ${format}${reason ? ` (${reason})` : ''}; convert only accepts a legacy gstack DESIGN.md\n`);
        return 1;
      }
      let out: string;
      try {
        out = renderDesignMd(convertLegacy(loaded.doc), { emitFrontmatter: true });
      } catch (err) {
        if (err instanceof DesignMdEditRefused) { process.stderr.write(`${SENTINEL.DESIGN_MD_CONVERT_REFUSED}: ${err.message.replace(/^[A-Z_]+: /, '')}\n`); return 2; }
        throw err;
      }
      if (flags.has('--write')) {
        fs.writeFileSync(`${file}.legacy.bak`, loaded.text);
        atomicWriteSync(file, out);
        process.stdout.write(`${SENTINEL.DESIGN_MD_FORMAT}: spec\n${SENTINEL.DESIGN_MD_WRITTEN}: ${file}\n${SENTINEL.DESIGN_MD_BACKUP}: ${file}.legacy.bak\n`);
      } else {
        process.stdout.write(out);
      }
      return 0;
    }
    case 'tokens': {
      const file = resolveFile(positional[0]);
      const loaded = load(file);
      const flat = tokensFlat(loaded?.doc.frontmatter ?? null);
      process.stdout.write(JSON.stringify({ file, format: detectFormat(loaded?.doc ?? null).format, ...flat }, null, 2) + '\n');
      for (const e of flat.errors) process.stderr.write(e + '\n');
      return 0;
    }
    case 'mark': {
      const choice = positional[0] as FormatChoice | undefined;
      if (!choice || !(FORMAT_CHOICES as readonly string[]).includes(choice)) {
        process.stderr.write(`usage: gstack-design-md.ts mark <${FORMAT_CHOICES.join('|')}> [DESIGN.md]\n`);
        return 2;
      }
      const file = resolveFile(positional[1]);
      const loaded = load(file);
      if (!loaded) { process.stdout.write(`${SENTINEL.DESIGN_MD_FORMAT}: missing\n`); return 1; }
      const { format } = detectFormat(loaded.doc);
      if ((choice === 'spec' && format !== 'spec') || (choice === 'legacy-keep' && format === 'spec')) {
        process.stderr.write(`${SENTINEL.DESIGN_MD_CONVERT_REFUSED}: mark ${choice} contradicts the file's format (${format}); file unchanged\n`);
        return 2;
      }
      atomicWriteSync(file, insertMarker(loaded.text, choice));
      process.stdout.write(`${SENTINEL.DESIGN_MD_MARKER}: ${choice}\n`);
      return 0;
    }
    default:
      process.stderr.write(`usage: gstack-design-md.ts check [file] | lint [file] [--json] | export [file] --format ${EXPORT_FORMATS.join('|')} [--out path] | diff <prev> <next> [--json] [--fail-on-drop] | convert [file] [--write] | tokens [file] | mark <${FORMAT_CHOICES.join('|')}> [file]\n`);
      return 2;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (err) {
    const e = err as Error;
    process.stderr.write(`${SENTINEL.DESIGN_MD_INTERNAL_ERROR}: ${e?.name ?? 'Error'}: ${String(e?.message ?? e).slice(0, 300)}\n`);
    process.exitCode = 3;
  }
}
